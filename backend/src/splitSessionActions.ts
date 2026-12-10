import { Types, trusted } from 'mongoose';
import { ExpenseModel, expenseJson, findExpenseByRequest, publishGroupChange } from './groupStore';
import { MoneyInputError } from './money';
import { publishSplitSessionUpdate, splitSessionJson } from './splitSessionEvents';
import { SplitSessionModel, type SplitSessionRecord } from './splitSessionStore';
import { proportionalShares } from './splitting';
import { isDuplicateKey } from './userStore';

export class SplitActionError extends Error {
  constructor(public readonly status: number, message: string, public readonly session?: SplitSessionRecord) {
    super(message);
  }
}

export async function applyClaimAction(session: SplitSessionRecord, actorId: string, body: unknown) {
  const fields = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const unitId = typeof fields.unitId === 'string' ? fields.unitId : '';
  const action = fields.action;
  if (!unitId || (action !== 'claim' && action !== 'unclaim')) {
    throw new SplitActionError(400, 'Choose an item and specify claim or unclaim.');
  }
  if (session.status !== 'open') {
    throw new SplitActionError(409, 'This split session has already been finalized.', session);
  }
  const unit = session.units.find(item => item.unitId === unitId);
  if (!unit) throw new SplitActionError(404, 'Receipt item unit not found.');
  if (action === 'unclaim') {
    if (!unit.ownerId) return { session: splitSessionJson(session) };
    if (unit.ownerId.toString() !== actorId) {
      throw new SplitActionError(403, 'Only the member who claimed this item can release it.', session);
    }
  }
  const expectedOwner = action === 'claim' ? null : new Types.ObjectId(actorId);
  const nextOwner = action === 'claim' ? new Types.ObjectId(actorId) : null;
  const updated = await SplitSessionModel.findOneAndUpdate(
    { _id: session._id, status: 'open', units: trusted({ $elemMatch: { unitId: { $eq: unitId }, ownerId: expectedOwner } }) },
    { $set: { 'units.$.ownerId': nextOwner }, $inc: { version: 1, sequence: 1 } },
    { returnDocument: 'after', runValidators: true },
  ).lean<SplitSessionRecord>();
  if (!updated) {
    const latest = await SplitSessionModel.findById(session._id).lean<SplitSessionRecord>() ?? session;
    const msg = latest.status !== 'open'
      ? 'This split session has already been finalized.'
      : 'This item is already claimed. Refresh to see the latest allocations.';
    throw new SplitActionError(409, msg, latest);
  }
  publishSplitSessionUpdate(updated, action, actorId);
  return { session: splitSessionJson(updated) };
}

function sharesFor(session: SplitSessionRecord) {
  const totals = new Map<string, number>();
  for (const unit of session.units) {
    if (!unit.ownerId) throw new MoneyInputError('Assign every receipt item before finalizing the split.');
    const userId = unit.ownerId.toString();
    totals.set(userId, (totals.get(userId) ?? 0) + unit.amountCents);
  }
  const extraCents = (session.taxCents ?? 0) + (session.tipCents ?? 0);
  const items = [...totals.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([userId, amountCents]) => ({ userId, amountCents }));
  if (items.reduce((sum, item) => sum + item.amountCents, 0) + extraCents !== session.amountCents) {
    throw new MoneyInputError('Assigned item amounts do not reconcile with the expense total.');
  }
  return proportionalShares(items, extraCents).map(share => ({ ...share, userId: new Types.ObjectId(share.userId) }));
}

export async function finalizeSplitSession(session: SplitSessionRecord, actorId: string) {
  if (session.status !== 'open') {
    throw new SplitActionError(409, 'This split session has already been finalized.', session);
  }
  const shares = sharesFor(session);
  const requestId = `split-session-${session._id.toHexString()}`;
  const taxCents = session.taxCents ?? 0;
  const tipCents = session.tipCents ?? 0;
  let expense;
  try {
    expense = await ExpenseModel.create({
      groupId: session.groupId, description: session.description, amountCents: session.amountCents,
      subtotalCents: session.amountCents - taxCents - tipCents, taxCents, tipCents,
      currency: session.currency, paidBy: session.paidBy, createdBy: session.createdBy,
      splitMode: 'custom' as const, shares, requestId, splitSessionId: session._id,
    });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    expense = await findExpenseByRequest(session.groupId, session.createdBy.toHexString(), requestId);
    if (!expense) throw error;
  }
  const finalized = await SplitSessionModel.findOneAndUpdate(
    { _id: session._id, status: 'open' },
    { $set: { status: 'finalized', finalizedExpenseId: expense._id }, $inc: { version: 1, sequence: 1 } },
    { returnDocument: 'after', runValidators: true },
  ).lean<SplitSessionRecord>();
  if (!finalized) {
    const latest = await SplitSessionModel.findById(session._id).lean<SplitSessionRecord>() ?? session;
    throw new SplitActionError(409, 'This split session has already been finalized.', latest);
  }
  publishSplitSessionUpdate(finalized, 'finalized', actorId);
  publishGroupChange(finalized.groupId.toString(), 'split-finalized');
  return { session: splitSessionJson(finalized), expense: expenseJson(expense) };
}
