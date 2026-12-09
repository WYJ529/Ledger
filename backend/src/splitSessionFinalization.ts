import { Types } from 'mongoose';
import { publishGroupChange, ExpenseModel, expenseJson } from './groupStore';
import { MoneyInputError } from './money';
import { publishSplitSessionUpdate, splitSessionJson } from './splitSessionEvents';
import { proportionalShares } from './splitting';
import {
  operationJson,
  sameOperationPayload, SplitOperationError,
} from './splitSessionOperations';
import { currentOperation, findSessionByOperationKey, SplitSessionModel, type SplitSessionRecord } from './splitSessionStore';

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

type PostedExpense = Pick<NonNullable<Awaited<ReturnType<typeof ExpenseModel.findOne>>>,
  'groupId' | 'createdBy' | 'description' | 'amountCents' | 'currency' | 'paidBy' | 'splitMode' | 'splitSessionId'> & {
  shares: readonly { userId: Types.ObjectId; amountCents: number }[];
};

function postedExpenseDetails(expense: PostedExpense) {
  return JSON.stringify({
    groupId: expense.groupId, createdBy: expense.createdBy, description: expense.description,
    amountCents: expense.amountCents, currency: expense.currency, paidBy: expense.paidBy,
    splitMode: expense.splitMode, splitSessionId: expense.splitSessionId,
    shares: expense.shares.map(share => `${share.userId.toString()}:${share.amountCents}`).sort(),
  });
}

async function postSplitExpense(session: SplitSessionRecord) {
  const shares = sharesFor(session);
  const requestId = `split-session-${session._id.toHexString()}`;
  const taxCents = session.taxCents ?? 0;
  const tipCents = session.tipCents ?? 0;
  const entry = {
    groupId: session.groupId, description: session.description, amountCents: session.amountCents,
    subtotalCents: session.amountCents - taxCents - tipCents, taxCents, tipCents,
    currency: session.currency, paidBy: session.paidBy, createdBy: session.createdBy,
    splitMode: 'custom' as const, shares, requestId, splitSessionId: session._id,
  };
  try {
    return await ExpenseModel.create(entry);
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const expense = await ExpenseModel.findOne().setOptions({ sanitizeFilter: true })
      .where('groupId').equals(new Types.ObjectId(session.groupId.toHexString()))
      .where('createdBy').equals(new Types.ObjectId(session.createdBy.toHexString()))
      .where('requestId').equals(requestId);
    if (!expense || postedExpenseDetails(expense) !== postedExpenseDetails(entry)) {
      throw new SplitOperationError(409, 'A conflicting expense already uses this split session.');
    }
    return expense;
  }
}

/** Finish a persisted intent after a lost response or a process restart. */
export async function finishFinalization(session: SplitSessionRecord) {
  const operationKey = session.finalizeOperationKey;
  const actorId = session.finalizeActorId?.toString();
  if (session.status !== 'finalizing' || !operationKey || !actorId || !currentOperation(session, operationKey, actorId)) {
    throw new SplitOperationError(503, 'The split finalization state is unavailable. Retry shortly.');
  }
  const expense = await postSplitExpense(session);
  const nextVersion = session.version + 1;
  const nextSequence = session.sequence + 1;
  const finalized = await SplitSessionModel.findOneAndUpdate({
    _id: session._id, groupId: session.groupId, status: 'finalizing', finalizeOperationKey: { $eq: operationKey },
    finalizeActorId: { $eq: new Types.ObjectId(actorId) }, version: { $eq: session.version },
  }, {
    $set: { status: 'finalized', finalizedExpenseId: expense._id,
      'operations.$[operation].state': 'complete', 'operations.$[operation].version': nextVersion,
      'operations.$[operation].sequence': nextSequence, 'operations.$[operation].expenseId': expense._id },
    $inc: { version: 1, sequence: 1 },
    $push: { events: { sequence: nextSequence, type: 'finalized', operationKey, actorId, occurredAt: new Date() } },
  }, { returnDocument: 'after', runValidators: true, arrayFilters: [{ 'operation.operationKey': { $eq: operationKey } }] }).lean<SplitSessionRecord>();
  if (!finalized) {
    const latest = await SplitSessionModel.findById(session._id).lean<SplitSessionRecord>();
    const operation = latest && currentOperation(latest, operationKey, actorId);
    if (latest?.status === 'finalized' && latest.finalizedExpenseId?.toString() === expense._id.toString() && operation) {
      return { session: latest, operation, expense: expenseJson(expense) };
    }
    throw new SplitOperationError(503, 'The split was posted and is finishing. Refresh the group to recover its result.');
  }
  publishSplitSessionUpdate(finalized, 'finalized', operationKey, actorId);
  publishGroupChange(finalized.groupId.toString(), 'split-finalized');
  const operation = currentOperation(finalized, operationKey, actorId);
  if (!operation) throw new SplitOperationError(503, 'Refresh the group to recover the finalization result.');
  return { session: finalized, operation, expense: expenseJson(expense) };
}

interface FinalizeRequest {
  actorId: string;
  operationKey: string;
  version: number;
}
type Operation = SplitSessionRecord['operations'][number];

async function loadPostedExpense(expenseId?: Types.ObjectId) {
  const expense = expenseId && await ExpenseModel.findById(expenseId).lean();
  if (!expense) throw new SplitOperationError(503, 'The finalized split expense is unavailable. Retry shortly.');
  return expenseJson(expense);
}

function finalizedResult(session: SplitSessionRecord, operation: Operation | undefined, expense: ReturnType<typeof expenseJson>) {
  return { session: splitSessionJson(session), ...(operation ? { operation: operationJson(session, operation) } : {}), expense };
}

async function findConcurrentFinalization(session: SplitSessionRecord, request: FinalizeRequest) {
  const latest = await findSessionByOperationKey(request.operationKey);
  if (!latest) return session;
  const operation = currentOperation(latest, request.operationKey, request.actorId);
  if (!latest._id.equals(session._id) || !operation || !sameOperationPayload(operation, 'finalize', { version: request.version })) {
    throw new SplitOperationError(409, 'This operation key has already been used.', session);
  }
  return latest;
}

async function lockFinalization(session: SplitSessionRecord, request: FinalizeRequest) {
  const { version, operationKey, actorId } = request;
  if (session.version !== version) throw new SplitOperationError(409, 'The split session has changed. Refresh before finalizing.', session);
  sharesFor(session);
  return SplitSessionModel.findOneAndUpdate({ _id: session._id, status: 'open', version }, {
    $set: { status: 'finalizing', finalizeOperationKey: operationKey, finalizeActorId: actorId },
    $push: { operations: { operationKey, actorId, type: 'finalize', payload: { version }, state: 'pending',
      version, sequence: session.sequence, createdAt: new Date() } },
  }, { returnDocument: 'after', runValidators: true }).lean<SplitSessionRecord>();
}

async function completeFinalization(session: SplitSessionRecord) {
  const result = await finishFinalization(session);
  return finalizedResult(result.session, result.operation, result.expense);
}

async function recoverLostLock(session: SplitSessionRecord, request: FinalizeRequest) {
  const latest = await SplitSessionModel.findById(session._id).lean<SplitSessionRecord>();
  const conflict = new SplitOperationError(409, 'The split session changed. Refresh before finalizing.', latest ?? session);
  if (!latest || latest.finalizeOperationKey !== request.operationKey) throw conflict;
  const replay = currentOperation(latest, request.operationKey, request.actorId);
  if (!replay || !sameOperationPayload(replay, 'finalize', { version: request.version })) throw conflict;
  if (latest.status === 'finalizing') return completeFinalization(latest);
  if (latest.status !== 'finalized' || !replay.expenseId) throw conflict;
  return finalizedResult(latest, replay, await loadPostedExpense(replay.expenseId));
}

export async function finalizeSession(session: SplitSessionRecord, request: FinalizeRequest) {
  const { actorId, operationKey, version } = request;
  const prior = currentOperation(session, operationKey, actorId);
  if (prior) {
    if (!sameOperationPayload(prior, 'finalize', { version })) {
      throw new SplitOperationError(409, 'This operation key was already used for different details.', session);
    }
    if (prior.state === 'complete' && prior.expenseId) {
      return finalizedResult(session, prior, await loadPostedExpense(prior.expenseId));
    }
  } else {
    session = await findConcurrentFinalization(session, request);
  }
  if (session.status === 'finalized') {
    const expense = await loadPostedExpense(session.finalizedExpenseId);
    if (session.finalizeOperationKey !== operationKey) throw new SplitOperationError(409, 'This split session has already been finalized.', session);
    return finalizedResult(session, currentOperation(session, operationKey, actorId), expense);
  }
  if (session.status === 'open') {
    const locked = await lockFinalization(session, request);
    return locked ? completeFinalization(locked) : recoverLostLock(session, request);
  }
  if (session.finalizeOperationKey !== operationKey || session.finalizeActorId?.toString() !== actorId) {
    throw new SplitOperationError(409, 'This split session is already being finalized.', session);
  }
  if (session.version !== version) throw new SplitOperationError(409, 'The split session changed. Refresh before finalizing.', session);
  return completeFinalization(session);
}
