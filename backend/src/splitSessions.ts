import { asyncHandler } from './asyncHandler';
import { MAX_AMOUNT_MINOR, MoneyInputError } from './money';
import { isRequestId } from './validation';
import { findMemberGroup, requireGroupMember, type GroupLocals } from './groupAccess';
import { Router } from 'express';
import { Types, trusted } from 'mongoose';
import { ExpenseModel, expenseJson } from './groupStore';
import { requireSession, type AuthenticatedLocals } from './session';
import type { SessionStore, UserStore } from './userStore';
import { currentOperation, SplitSessionModel, type SplitSessionRecord } from './splitSessionStore';
import { publishSplitSessionUpdate, splitSessionJson } from './splitSessionEvents';
import { claimUnit } from './splitSessionClaims';
import { finalizeSession, finishFinalization } from './splitSessionFinalization';
import {
  operationJson, parseOperationKey, parseVersion,
  sendOperationError, SplitOperationError, UNIT_ID,
} from './splitSessionOperations';

export { MAX_REASSIGNMENT_MUTATIONS } from './splitSessionClaimInput';
export { publishSplitSessionUpdate, splitSessionEvents, splitSessionJson, type SplitSessionUpdate } from './splitSessionEvents';
export type { SplitSessionOperation } from './splitSessionOperations';

const MAX_UNITS = 200;

function parseCents(value: unknown, minimum: number, message: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > MAX_AMOUNT_MINOR) {
    throw new MoneyInputError(message);
  }
  return value;
}

function parseCreateInput(body: unknown, group: { memberIds: Types.ObjectId[] }) {
  const fields = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const description = typeof fields.description === 'string' ? fields.description.trim() : '';
  if (!description || description.length > 100) throw new MoneyInputError('Enter a description of 1-100 characters.');
  if (fields.reviewed !== true) throw new MoneyInputError('Review and confirm the itemized receipt before starting a split session.');
  const amountCents = parseCents(fields.amountCents, 1, 'Enter a valid total in integer cents.');
  if (typeof fields.paidBy !== 'string' || !group.memberIds.some(id => id.toString() === fields.paidBy)) {
    throw new MoneyInputError('Choose a payer who belongs to the group.');
  }
  if (!Array.isArray(fields.units) || fields.units.length < 1 || fields.units.length > MAX_UNITS) {
    throw new MoneyInputError('Enter between 1 and 200 receipt item units.');
  }
  const seen = new Set<string>();
  const units = fields.units.map((entry: unknown) => {
    const unit = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    const unitId = unit.unitId;
    const unitDescription = typeof unit.description === 'string' ? unit.description.trim() : '';
    if (typeof unitId !== 'string' || !UNIT_ID.test(unitId) || seen.has(unitId)) {
      throw new MoneyInputError('Every receipt item needs a unique valid unit ID.');
    }
    if (!unitDescription || unitDescription.length > 100) throw new MoneyInputError('Each receipt item needs a description of 1-100 characters.');
    const cents = parseCents(unit.amountCents, 1, 'Each receipt item must have a positive integer-cent amount.');
    seen.add(unitId);
    return { unitId, description: unitDescription, amountCents: cents, ownerId: null };
  });
  const { taxCents: tax = 0, tipCents: tip = 0 } = fields;
  const extraMessage = 'Enter tax and tip in non-negative integer cents.';
  const taxCents = parseCents(tax, 0, extraMessage);
  const tipCents = parseCents(tip, 0, extraMessage);
  if (units.reduce((sum, unit) => sum + unit.amountCents, 0) + taxCents + tipCents !== amountCents) {
    throw new MoneyInputError('Receipt item amounts, tax and tip must add up exactly to the reviewed total.');
  }
  return { description, amountCents, taxCents, tipCents, paidBy: fields.paidBy, units };
}

function submittedReceipt(value: SplitSessionRecord | ReturnType<typeof parseCreateInput>) {
  return JSON.stringify({
    description: value.description, amountCents: value.amountCents, taxCents: value.taxCents ?? 0,
    tipCents: value.tipCents ?? 0, paidBy: value.paidBy.toString(),
    units: value.units.map(({ unitId, description, amountCents }) => ({ unitId, description, amountCents })),
  });
}

async function authorizedSplitSession(sessionId: unknown, userId: string) {
  if (typeof sessionId !== 'string' || !Types.ObjectId.isValid(sessionId)) return null;
  const session = await SplitSessionModel.findById(new Types.ObjectId(sessionId)).lean<SplitSessionRecord>();
  if (!session) return null;
  const group = await findMemberGroup(session.groupId.toHexString(), userId);
  return group ? { session, group } : null;
}

/** REST endpoints for the UC-04/UC-05 split-session state machine. */
export function createSplitSessionsRouter(users: UserStore, sessions: SessionStore): Router {
  const router = Router();
  router.use(requireSession(users, sessions));
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

  router.post('/groups/:groupId/split-sessions', requireGroupMember, asyncHandler(async (req, res) => {
    const { user, group } = res.locals as GroupLocals;
    if (group.ownerId.toString() !== user.id) { res.status(403).json({ error: 'Only the group owner can start a split session.' }); return; }
    const createRequestId: unknown = req.body?.requestId;
    try {
      const input = parseCreateInput(req.body, group);
      if (!isRequestId(createRequestId)) {
        throw new MoneyInputError('A valid session submission ID is required.');
      }
      // Fixed query paths and validated values keep client objects out of MongoDB query syntax.
      const findSubmitted = () => SplitSessionModel.findOne().setOptions({ sanitizeFilter: true })
        .where('groupId').equals(new Types.ObjectId(group._id.toHexString()))
        .where('createdBy').equals(new Types.ObjectId(user.id))
        .where('createRequestId').equals(createRequestId).lean<SplitSessionRecord>();
      let existing = await findSubmitted();
      if (!existing) {
        try {
          const created = await SplitSessionModel.create({
            ...input, groupId: group._id, createdBy: user.id, createRequestId, currency: group.currency,
            status: 'open', version: 0, sequence: 1,
            operations: [], events: [{ sequence: 1, type: 'created', actorId: user.id, occurredAt: new Date() }],
          });
          const persisted = created.toObject<SplitSessionRecord>();
          publishSplitSessionUpdate(persisted, 'created', undefined, user.id);
          res.status(201).json({ session: splitSessionJson(persisted) });
          return;
        } catch (error) {
          if ((error as { code?: number }).code !== 11000) throw error;
          existing = await findSubmitted();
          if (!existing) throw error;
        }
      }
      if (submittedReceipt(existing) !== submittedReceipt(input)) {
        res.status(409).json({ error: 'This session submission ID was already used with different details.' });
        return;
      }
      res.json({ session: splitSessionJson(existing) });
    } catch (error) {
      if (!(error instanceof MoneyInputError)) throw error;
      res.status(400).json({ error: error.message });
    }
  }));

  router.get('/groups/:groupId/snapshot', requireGroupMember, asyncHandler(async (_req, res) => {
    const { group } = res.locals as GroupLocals;
    // A persisted owner-authorized intent can be completed even if the initiating device
    // lost its pending key. No new operation is invented and claims remain fenced.
    const pending = await SplitSessionModel.find({ groupId: group._id, status: 'finalizing' }).lean<SplitSessionRecord[]>();
    try {
      for (const session of pending) await finishFinalization(session);
    } catch (error) {
      if (!(error instanceof SplitOperationError)) throw error;
      res.status(error.status).json({ error: error.message }); return;
    }
    const [expenses, splitSessions] = await Promise.all([
      ExpenseModel.find({ groupId: group._id, deletedAt: null }).sort({ createdAt: -1, _id: -1 }).lean(),
      SplitSessionModel.find({ groupId: group._id }, { operations: 0, events: 0 }).sort({ createdAt: -1, _id: -1 })
        .lean<Omit<SplitSessionRecord, 'operations' | 'events'>[]>(),
    ]);
    res.json({
      groupId: group._id.toString(),
      expenses: expenses.map(expenseJson),
      splitSessions: splitSessions.map(splitSessionJson),
    });
  }));

  router.post('/split-sessions/:sessionId/claims', asyncHandler(async (req, res) => {
    const { user } = res.locals as AuthenticatedLocals;
    const authorized = await authorizedSplitSession(req.params.sessionId, user.id);
    if (!authorized) { res.status(404).json({ error: 'Split session not found.' }); return; }
    const { session } = authorized;
    try {
      res.json(await claimUnit(session, user.id, req.body));
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        const latest = await SplitSessionModel.findById(session._id).lean<SplitSessionRecord>();
        sendOperationError(res, new SplitOperationError(409, 'This operation key has already been used.', latest ?? session));
        return;
      }
      sendOperationError(res, error);
    }
  }));

  router.post('/split-sessions/:sessionId/finalize', asyncHandler(async (req, res) => {
    const { user } = res.locals as AuthenticatedLocals;
    const authorized = await authorizedSplitSession(req.params.sessionId, user.id);
    if (!authorized) { res.status(404).json({ error: 'Split session not found.' }); return; }
    if (authorized.group.ownerId.toString() !== user.id) { res.status(403).json({ error: 'Only the group owner can finalize a split session.' }); return; }
    try {
      const version = parseVersion(req.body?.version);
      const operationKey = parseOperationKey(req.body?.operationKey);
      res.json(await finalizeSession(authorized.session, { actorId: user.id, version, operationKey }));
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        res.status(409).json({ error: 'This operation key has already been used. Refresh the split session.' });
        return;
      }
      sendOperationError(res, error);
    }
  }));

  router.get('/operations/:operationKey', asyncHandler(async (req, res) => {
    const { user } = res.locals as AuthenticatedLocals;
    const operationKey = req.params.operationKey;
    if (!isRequestId(operationKey)) { res.status(404).json({ error: 'Operation not found.' }); return; }
    // Authorization is part of the query: a member cannot use a guessed key to probe another member's outcome.
    const session = await SplitSessionModel.findOne().setOptions({ sanitizeFilter: true })
      .where('operations', trusted({ $elemMatch: {
        operationKey: { $eq: operationKey }, actorId: { $eq: new Types.ObjectId(user.id) },
      } })).lean<SplitSessionRecord>();
    if (!session) { res.status(404).json({ error: 'Operation not found.' }); return; }
    const operation = currentOperation(session, operationKey, user.id);
    if (!operation) { res.status(404).json({ error: 'Operation not found.' }); return; }
    const group = await findMemberGroup(session.groupId.toHexString(), user.id);
    if (!group) { res.status(404).json({ error: 'Operation not found.' }); return; }
    const expenseId = operation.expenseId ?? (operation.state === 'pending' ? session.finalizedExpenseId : undefined);
    const expense = expenseId ? await ExpenseModel.findById(expenseId).lean() : null;
    res.json({ operation: operationJson(session, operation), ...(expense ? { expense: expenseJson(expense) } : {}) });
  }));
  return router;
}
