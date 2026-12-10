import { Router } from 'express';
import { Types } from 'mongoose';
import { ExpenseModel, expenseJson, findMemberGroup, requireGroupMember, type GroupLocals } from './groupStore';
import { MAX_AMOUNT_MINOR, MoneyInputError } from './money';
import { requireSession, type AuthenticatedLocals } from './session';
import { applyClaimAction, finalizeSplitSession, SplitActionError } from './splitSessionActions';
import { publishSplitSessionUpdate, splitSessionJson } from './splitSessionEvents';
import { SplitSessionModel, type SplitSessionRecord } from './splitSessionStore';
import { isDuplicateKey, type SessionStore, type UserStore } from './userStore';
import { isRequestId } from './validation';

export { publishSplitSessionUpdate, splitSessionEvents, splitSessionJson, type SplitSessionUpdate } from './splitSessionEvents';

const MAX_UNITS = 200;
const UNIT_ID = /^[A-Za-z0-9_-]{1,80}$/;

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
  const extraMessage = 'Enter tax and tip in non-negative integer cents.';
  const taxCents = parseCents(fields.taxCents ?? 0, 0, extraMessage);
  const tipCents = parseCents(fields.tipCents ?? 0, 0, extraMessage);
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

/** REST endpoints for Let's Go Dutch itemized receipt splitting. */
export function createSplitSessionsRouter(users: UserStore, sessions: SessionStore): Router {
  const router = Router();
  router.use(requireSession(users, sessions));

  router.post('/groups/:groupId/split-sessions', requireGroupMember, async (req, res) => {
    const { user, group } = res.locals as GroupLocals;
    if (group.ownerId.toString() !== user.id) { res.status(403).json({ error: 'Only the group owner can start a split session.' }); return; }
    const createRequestId: unknown = req.body?.requestId;
    const input = parseCreateInput(req.body, group);
    if (!isRequestId(createRequestId)) throw new MoneyInputError('A valid session submission ID is required.');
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
        });
        const persisted = created.toObject<SplitSessionRecord>();
        publishSplitSessionUpdate(persisted, 'created', user.id);
        res.status(201).json({ session: splitSessionJson(persisted) });
        return;
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        existing = await findSubmitted();
        if (!existing) throw error;
      }
    }
    if (submittedReceipt(existing) !== submittedReceipt(input)) {
      res.status(409).json({ error: 'This session submission ID was already used with different details.' });
      return;
    }
    res.json({ session: splitSessionJson(existing) });
  });

  router.get('/groups/:groupId/snapshot', requireGroupMember, async (_req, res) => {
    const { group } = res.locals as GroupLocals;
    const [expenses, splitSessions] = await Promise.all([
      ExpenseModel.find({ groupId: group._id, deletedAt: null }).sort({ createdAt: -1, _id: -1 }).lean(),
      SplitSessionModel.find({ groupId: group._id }).sort({ createdAt: -1, _id: -1 }).lean<SplitSessionRecord[]>(),
    ]);
    res.json({ groupId: group._id.toString(), expenses: expenses.map(expenseJson), splitSessions: splitSessions.map(splitSessionJson) });
  });

  router.post('/split-sessions/:sessionId/claims', async (req, res) => {
    const { user } = res.locals as AuthenticatedLocals;
    const authorized = await authorizedSplitSession(req.params.sessionId, user.id);
    if (!authorized) { res.status(404).json({ error: 'Split session not found.' }); return; }
    try {
      res.json(await applyClaimAction(authorized.session, user.id, req.body));
    } catch (error) {
      if (!(error instanceof SplitActionError)) throw error;
      res.status(error.status).json({ error: error.message, ...(error.session ? { session: splitSessionJson(error.session) } : {}) });
    }
  });

  router.post('/split-sessions/:sessionId/finalize', async (req, res) => {
    const { user } = res.locals as AuthenticatedLocals;
    const authorized = await authorizedSplitSession(req.params.sessionId, user.id);
    if (!authorized) { res.status(404).json({ error: 'Split session not found.' }); return; }
    if (authorized.group.ownerId.toString() !== user.id) { res.status(403).json({ error: 'Only the group owner can finalize a split session.' }); return; }
    try {
      res.json(await finalizeSplitSession(authorized.session, user.id));
    } catch (error) {
      if (!(error instanceof SplitActionError)) throw error;
      res.status(error.status).json({ error: error.message, ...(error.session ? { session: splitSessionJson(error.session) } : {}) });
    }
  });

  return router;
}
