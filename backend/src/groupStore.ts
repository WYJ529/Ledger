import { EventEmitter } from 'node:events';
import type { RequestHandler } from 'express';
import { MAX_AMOUNT_MINOR } from './money';
import { Schema, model, Types } from 'mongoose';
import { SplitSessionModel } from './splitSessionStore';
import { CURRENCIES } from './currencies';
import type { AuthenticatedLocals } from './session';

export { expenseJson, importedByUser } from './groupExpenseJson';

export interface GroupMembershipChange {
  groupId: string; type: 'joined' | 'left' | 'removed' | 'deleted';
  /** Internal delivery hint: never included in a client notification. */
  affectedUserId?: string;
}

/** Invalidate clients' rosters after persistence; REST remains the source of truth. */
export const groupMembershipEvents = new EventEmitter();

export function publishMembershipChange(change: GroupMembershipChange): void {
  try { groupMembershipEvents.emit('changed', change); }
  catch {
    // A transport failure must not turn a committed join into a failed HTTP response.
  }
}

export interface GroupChange { groupId: string; type: 'expense-added' | 'expense-updated' | 'expense-deleted' | 'renamed' | 'split-finalized' }
export function publishGroupChange(groupId: string, type: GroupChange['type']): void {
  try { groupMembershipEvents.emit('groupChanged', { groupId, type } satisfies GroupChange); }
  catch { /* A committed write must not fail because a transport listener failed. */ }
}

const groupSchema = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 60 },
  description: { type: String, trim: true, maxlength: 240, default: '' },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  memberIds: { type: [Schema.Types.ObjectId], required: true, index: true },
  currency: { type: String, required: true, enum: CURRENCIES, default: 'CAD' },
  createRequestId: { type: String, maxlength: 80 },
  deletedAt: { type: Date },
}, { timestamps: true });
groupSchema.index({ ownerId: 1, createRequestId: 1 }, { unique: true, partialFilterExpression: { createRequestId: { $type: 'string' } } });

const invitationSchema = new Schema({
  tokenHash: { type: String, required: true, unique: true },
  groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true, index: true },
  inviterId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
}, { timestamps: true });

const shareSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  amountCents: { type: Number, required: true, min: 0, max: MAX_AMOUNT_MINOR, validate: Number.isSafeInteger },
  percentageBasisPoints: { type: Number, min: 0, max: 10000, validate: Number.isSafeInteger },
  // Adjusted split only: the signed amount added to (or deducted from) this member's equal share.
  adjustmentCents: { type: Number, min: -MAX_AMOUNT_MINOR, max: MAX_AMOUNT_MINOR, validate: Number.isSafeInteger },
}, { _id: false });

const expenseSchema = new Schema({
  groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
  description: { type: String, required: true, maxlength: 100 },
  amountCents: { type: Number, required: true, min: 1, max: MAX_AMOUNT_MINOR, validate: Number.isSafeInteger },
  subtotalCents: { type: Number, min: 1, max: MAX_AMOUNT_MINOR, validate: Number.isSafeInteger },
  taxCents: { type: Number, min: 0, max: MAX_AMOUNT_MINOR, validate: Number.isSafeInteger },
  tipCents: { type: Number, min: 0, max: MAX_AMOUNT_MINOR, validate: Number.isSafeInteger },
  customCalculation: { type: Schema.Types.Mixed },
  currency: { type: String, required: true },
  paidBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  splitMode: { type: String, required: true, enum: ['equal', 'custom', 'percentage', 'adjusted'] },
  shares: { type: [shareSchema], required: true },
  // A retried submission cannot create the same expense twice.
  requestId: { type: String, required: true, maxlength: 80 },
  deletedAt: { type: Date },
  // Finalized item allocations are an immutable receipt snapshot.
  splitSessionId: { type: Schema.Types.ObjectId, ref: 'SplitSession' },
  // A copy of a device-local expense; this snapshot is never synchronized back.
  personalEntry: { type: Schema.Types.Mixed },
  // Members who saved their share to their personal ledger. Each member only ever sees their own flag.
  importedBy: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
}, { timestamps: true });
expenseSchema.index({ groupId: 1, createdBy: 1, requestId: 1 }, { unique: true });
expenseSchema.index({ groupId: 1, createdAt: -1, _id: -1 });

export const GroupModel = model('Group', groupSchema);
export const GroupInvitationModel = model('GroupInvitation', invitationSchema);
export const ExpenseModel = model('Expense', expenseSchema);

/** Keep shared history accessible to surviving members. The member array order is the join order. */
export async function removeAccountGroups(userId: Types.ObjectId): Promise<void> {
  for await (const group of GroupModel.find({ memberIds: userId, deletedAt: null }).select('_id').cursor()) {
    // Both the successor and the removal are computed against the current roster in one write.
    const updated = await GroupModel.findOneAndUpdate({ _id: group._id, memberIds: userId, deletedAt: null }, [
      { $set: { memberIds: { $filter: { input: '$memberIds', cond: { $ne: ['$$this', userId] } } } } },
      { $set: {
        createRequestId: { $cond: [{ $eq: ['$ownerId', userId] }, '$$REMOVE', '$createRequestId'] },
        ownerId: { $cond: [{ $eq: ['$ownerId', userId] },
          { $ifNull: [{ $arrayElemAt: ['$memberIds', 0] }, '$ownerId'] }, '$ownerId'] },
        deletedAt: { $cond: [{ $eq: [{ $size: '$memberIds' }, 0] }, '$$NOW', '$deletedAt'] },
      } },
    ], { updatePipeline: true, returnDocument: 'after' });
    if (updated && !updated.deletedAt) publishMembershipChange({ groupId: group.id, type: 'left', affectedUserId: userId.toString() });
  }
  const closedGroups = await GroupModel.find({ ownerId: userId, deletedAt: { $ne: null } }).select('_id');
  const closed = closedGroups.map(group => group._id);
  await ExpenseModel.deleteMany({ groupId: { $in: closed } });
  await SplitSessionModel.deleteMany({ groupId: { $in: closed } });
  await GroupInvitationModel.deleteMany({ $or: [{ inviterId: userId }, { groupId: { $in: closed } }] });
  await GroupModel.deleteMany({ _id: { $in: closed } });
  for (const id of closed) publishMembershipChange({ groupId: id.toString(), type: 'deleted' });

  await ExpenseModel.updateMany({ importedBy: userId }, { $pull: { importedBy: userId } });
}

export async function initGroupStores(): Promise<void> {
  await Promise.all([GroupModel.init(), ExpenseModel.init(), GroupInvitationModel.init()]);
}

/** Read current membership; callers must not reuse this across requests or broadcasts. */
export async function findMemberGroup(groupId: unknown, userId: string) {
  if (typeof groupId !== 'string' || !Types.ObjectId.isValid(groupId) || !Types.ObjectId.isValid(userId)) return null;
  return GroupModel.findOne().setOptions({ sanitizeFilter: true })
    .where('_id').equals(new Types.ObjectId(groupId))
    .where('memberIds').equals(new Types.ObjectId(userId))
    .where('deletedAt').equals(null).lean();
}

export type GroupLocals = AuthenticatedLocals & { group: NonNullable<Awaited<ReturnType<typeof findMemberGroup>>> };

/** Run after session authentication; nonmembers and deleted groups share the same 404. */
export const requireGroupMember: RequestHandler = (req, res, next) => {
  const { user } = res.locals as AuthenticatedLocals;
  findMemberGroup(req.params.groupId, user.id).then(group => {
    if (!group) { res.status(404).json({ error: 'Group not found.' }); return; }
    res.locals.group = group;
    next();
  }, next);
};

export async function findActiveExpense(groupId: Types.ObjectId, expenseId: unknown) {
  if (typeof expenseId !== 'string' || !/^[a-f\d]{24}$/i.test(expenseId)) return null;
  return ExpenseModel.findOne().setOptions({ sanitizeFilter: true })
    .where('_id').equals(new Types.ObjectId(expenseId))
    .where('deletedAt').equals(null)
    .where('groupId').equals(new Types.ObjectId(groupId.toHexString())).lean();
}

export async function findExpenseByRequest(groupId: Types.ObjectId, createdBy: string, requestId: string) {
  return ExpenseModel.findOne().setOptions({ sanitizeFilter: true })
    .where('groupId').equals(new Types.ObjectId(groupId.toHexString()))
    .where('createdBy').equals(new Types.ObjectId(createdBy))
    .where('requestId').equals(requestId).lean();
}
