import { isRequestId } from './validation';
import { publishGroupChange, ExpenseModel, GroupModel, expenseJson, findActiveExpense, findExpenseByRequest, importedByUser, requireGroupMember, type GroupLocals } from './groupStore';
import { Router } from 'express';
import { Types } from 'mongoose';
import { requireSession, type AuthenticatedLocals } from './session';
import { splitBill, calculateMeal } from './splitting';
import { parseMoney, MoneyInputError } from './money';
import { minorUnitDigits } from './currencies';
import { isDuplicateKey, type UserStore, type SessionStore } from './userStore';
import { groupManagementRouter, groupJson } from './groupManagement';
import { entrySharingRouter } from './entrySharing';

function expenseDescription(value: unknown): string {
  const description = typeof value === 'string' ? value.trim() : '';
  if (!description || description.length > 100) throw new MoneyInputError('Enter a description of 1-100 characters.');
  return description;
}

function expenseInput(body: unknown, group: { memberIds: Types.ObjectId[]; currency: string }) {
  const fields = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const description = expenseDescription(fields.description);
  // Amounts are integer minor units of the group's currency (cents, or whole yen and won).
  const digits = minorUnitDigits(group.currency);
  const amountCents = parseMoney(fields.amount, false, digits);
  const subtotalCents = fields.subtotal === undefined ? amountCents : parseMoney(fields.subtotal, false, digits);
  const taxCents = fields.tax === undefined ? 0 : parseMoney(fields.tax, true, digits);
  const tipCents = fields.tip === undefined ? 0 : parseMoney(fields.tip, true, digits);
  if (subtotalCents + taxCents + tipCents !== amountCents) {
    throw new MoneyInputError('Subtotal, tax and tip must add up to the total.');
  }
  const memberIds = group.memberIds.map(id => id.toString());
  if (typeof fields.paidBy !== 'string' || !memberIds.includes(fields.paidBy)) {
    throw new MoneyInputError('Choose a payer who belongs to the group.');
  }
  const shares = splitBill(amountCents, fields.splitMode, fields.shares, memberIds, digits);
  const meal = fields.customCalculation == null ? null : calculateMeal(fields.customCalculation, memberIds, digits);
  if (meal && (fields.splitMode !== 'custom' || meal.amountCents !== amountCents || meal.subtotalCents !== subtotalCents ||
    meal.taxCents !== taxCents || meal.tipCents !== tipCents || JSON.stringify(meal.shares) !== JSON.stringify(shares))) {
    throw new MoneyInputError('Meal amounts do not match the server calculation.');
  }
  return { description, amountCents, subtotalCents, taxCents, tipCents, currency: group.currency, paidBy: fields.paidBy,
    customCalculation: meal?.customCalculation ?? null,
    splitMode: fields.splitMode as 'equal' | 'custom' | 'percentage' | 'adjusted', shares };
}

function sameExpense(existing: Parameters<typeof expenseJson>[0], input: ReturnType<typeof expenseInput>) {
  return existing.description === input.description && existing.amountCents === input.amountCents &&
    (existing.subtotalCents ?? existing.amountCents) === input.subtotalCents &&
    (existing.taxCents ?? 0) === input.taxCents && (existing.tipCents ?? 0) === input.tipCents &&
    JSON.stringify(existing.customCalculation ?? null) === JSON.stringify(input.customCalculation) &&
    existing.currency === input.currency && existing.paidBy.toString() === input.paidBy && existing.splitMode === input.splitMode &&
    existing.shares.length === input.shares.length && existing.shares.every((share, index) => {
      const proposed = input.shares.at(index);
      return proposed !== undefined && share.userId.toString() === proposed.userId &&
        share.amountCents === proposed.amountCents && (share.percentageBasisPoints ?? undefined) === proposed.percentageBasisPoints &&
        (share.adjustmentCents ?? undefined) === proposed.adjustmentCents;
    });
}

export function groupExpensesRouter(users: UserStore, sessions: SessionStore): Router {
  const router = Router();
  router.use(requireSession(users, sessions));
  router.use(groupManagementRouter(users));

  router.get('/', async (_req, res) => {
    const { user } = res.locals as AuthenticatedLocals;
    const groups = await GroupModel.find({ memberIds: user.id, deletedAt: null }).sort({ createdAt: -1 }).lean();
    res.json({ groups: groups.map(groupJson) });
  });

  router.use('/:groupId', requireGroupMember);

  router.use(entrySharingRouter());

  router.get('/:groupId/summary', async (_req, res) => {
    const { group, user } = res.locals as GroupLocals;
    const members = await Promise.all(group.memberIds.map(async id => {
      const user = await users.findById(id.toString());
      return { id: id.toString(), displayName: user?.displayName ?? 'Former member', role: id.toString() === group.ownerId.toString() ? 'owner' : 'member' };
    }));
    // One aggregation produces consistent totals, including expenses beyond the displayed page.
    const [summary] = await ExpenseModel.aggregate<{
      totals: { totalCents: number; expenseCount: number }[];
      allocations: { _id: Types.ObjectId; amountCents: number }[];
      recent: Parameters<typeof expenseJson>[0][];
    }>([
      { $match: { groupId: group._id, deletedAt: null } },
      { $facet: {
        totals: [{ $group: { _id: null, totalCents: { $sum: '$amountCents' }, expenseCount: { $sum: 1 } } }],
        allocations: [{ $unwind: '$shares' }, { $group: { _id: '$shares.userId', amountCents: { $sum: '$shares.amountCents' } } }],
        recent: [{ $sort: { createdAt: -1, _id: -1 } }, { $limit: 50 }],
      } },
    ]);
    const totals = summary?.totals[0] ?? { totalCents: 0, expenseCount: 0 };
    if (!Number.isSafeInteger(totals.totalCents)) {
      res.status(422).json({ error: 'The group total exceeds the supported integer range.' }); return;
    }
    res.json({
      group: { ...groupJson(group), members },
      ...totals,
      memberShares: (summary?.allocations ?? []).map(item => ({ userId: item._id.toString(), amountCents: item.amountCents })),
      expenses: (summary?.recent ?? []).map(expense => {
        const canDelete = expense.createdBy.toString() === user.id || group.ownerId.toString() === user.id;
        return { ...expenseJson(expense), importedByMe: importedByUser(expense, user.id), canDelete,
          canEdit: canDelete && !('splitSessionId' in expense && expense.splitSessionId) };
      }),
      recentLimit: 50,
    });
  });

  router.post('/:groupId/expenses', async (req, res) => {
    const { group, user } = res.locals as GroupLocals;
    const body = req.body;
    const values = expenseInput(body, group);
    const requestId: unknown = body?.requestId;
    if (!isRequestId(requestId)) {
      throw new MoneyInputError('A valid submission ID is required.');
    }
    if (requestId.startsWith('split-session-')) {
      throw new MoneyInputError('This submission ID prefix is reserved for finalized split sessions.');
    }
    if (requestId.startsWith('personal-entry-')) {
      throw new MoneyInputError('This submission ID prefix is reserved for shared personal entries.');
    }
    const input = {
      groupId: group._id, createdBy: user.id, requestId,
      ...values,
    };
    // The unique index also protects against simultaneous duplicate requests.
    let created;
    try { created = await ExpenseModel.create(input); }
    catch (error) {
      if (!isDuplicateKey(error)) throw error;
      const existing = await findExpenseByRequest(group._id, user.id, requestId);
      if (!existing) throw error;
      if (!sameExpense(existing, values)) { res.status(409).json({ error: 'This submission was already saved with different details. Refresh the group before adding another bill.' }); return; }
      res.json({ expense: expenseJson(existing) });
      return;
    }
    publishGroupChange(group._id.toString(), 'expense-added');
    res.status(201).json({ expense: expenseJson(created) });
  });

  const revisionFilter = (revision: number) =>
    revision === 0 ? { $or: [{ __v: 0 }, { __v: { $exists: false } }] } : { __v: revision };

  router.put('/:groupId/expenses/:expenseId', async (req, res) => {
    const { group, user } = res.locals as GroupLocals;
    const existing = await findActiveExpense(group._id, req.params.expenseId);
    if (!existing) { res.status(404).json({ error: 'Expense not found.' }); return; }
    if (existing.splitSessionId) {
      res.status(409).json({ error: 'Finalized receipt allocations cannot be edited. Record a separate correction if needed.' }); return;
    }
    if (existing.createdBy.toString() !== user.id && group.ownerId.toString() !== user.id) {
      res.status(403).json({ error: 'Only the expense creator or group owner can edit this expense.' }); return;
    }
    const revision: unknown = req.body?.revision;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
      throw new MoneyInputError('Refresh the group to load the current expense version.');
    }
    const descriptionOnly = Object.keys(req.body as Record<string, unknown>).every(key => key === 'description' || key === 'revision');
    const input = descriptionOnly
      ? { description: expenseDescription(req.body.description) }
      : expenseInput(req.body, group);
    // An unchanged form or a retry after an uncertain response needs no further write.
    const unchanged = 'shares' in input ? sameExpense(existing, input) : existing.description === input.description;
    if (unchanged) { res.json({ expense: expenseJson(existing) }); return; }
    const updated = await ExpenseModel.findOneAndUpdate(
      { _id: existing._id, groupId: group._id, ...revisionFilter(revision) },
      { $set: { ...input, updatedBy: user.id }, $inc: { __v: 1 } }, { returnDocument: 'after', runValidators: true });
    if (!updated) {
      res.status(409).json({ error: 'This expense has changed since you opened it. Go back and refresh the group before editing again.' }); return;
    }
    publishGroupChange(group._id.toString(), 'expense-updated');
    res.json({ expense: expenseJson(updated) });
  });
  router.delete('/:groupId/expenses/:expenseId', async (req, res) => {
    const { group, user } = res.locals as GroupLocals;
    const existing = await findActiveExpense(group._id, req.params.expenseId);
    if (!existing) { res.status(404).json({ error: 'Expense not found.' }); return; }
    if (existing.createdBy.toString() !== user.id && group.ownerId.toString() !== user.id) {
      res.status(403).json({ error: 'Only the expense creator or group owner can delete this expense.' }); return;
    }
    const revision = typeof req.query.revision === 'string' && /^\d{1,15}$/.test(req.query.revision) ? Number(req.query.revision) : -1;
    if (!Number.isSafeInteger(revision) || revision < 0) {
      res.status(400).json({ error: 'Load the current expense version before deleting.' }); return;
    }
    const filter = { _id: existing._id, groupId: group._id, deletedAt: null, ...revisionFilter(revision) };
    // Retain the finalization's unique request ID so a concurrent replay cannot recreate a deleted bill.
    const removed = existing.splitSessionId
      ? (await ExpenseModel.updateOne(filter, { $set: { deletedAt: new Date() } })).modifiedCount
      : (await ExpenseModel.deleteOne(filter)).deletedCount;
    if (!removed) { res.status(409).json({ error: 'This expense changed. Review it before deleting.' }); return; }
    publishGroupChange(group._id.toString(), 'expense-deleted');
    res.status(204).end();
  });
  return router;
}
