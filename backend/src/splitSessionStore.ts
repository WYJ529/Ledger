import { MAX_AMOUNT_MINOR } from './money';
import { Schema, Types, model } from 'mongoose';

const splitUnitSchema = new Schema({
  unitId: { type: String, required: true, minlength: 1, maxlength: 80 },
  description: { type: String, required: true, maxlength: 100 },
  amountCents: { type: Number, required: true, min: 1, max: MAX_AMOUNT_MINOR, validate: Number.isSafeInteger },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
}, { _id: false });

const splitSessionSchema = new Schema({
  groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true, index: true },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  createRequestId: { type: String, required: true, maxlength: 80 },
  description: { type: String, required: true, trim: true, maxlength: 100 },
  amountCents: { type: Number, required: true, min: 1, max: MAX_AMOUNT_MINOR, validate: Number.isSafeInteger },
  taxCents: { type: Number, min: 0, max: MAX_AMOUNT_MINOR, default: 0, validate: Number.isSafeInteger },
  tipCents: { type: Number, min: 0, max: MAX_AMOUNT_MINOR, default: 0, validate: Number.isSafeInteger },
  currency: { type: String, required: true },
  paidBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  units: { type: [splitUnitSchema], required: true, validate: (units: unknown[]) => units.length >= 1 && units.length <= 200 },
  status: { type: String, required: true, enum: ['open', 'finalized'], default: 'open' },
  version: { type: Number, required: true, min: 0, default: 0 },
  sequence: { type: Number, required: true, min: 0, default: 0 },
  finalizedExpenseId: { type: Schema.Types.ObjectId, ref: 'Expense' },
}, { timestamps: true });

splitSessionSchema.index({ groupId: 1, createdAt: -1 });
splitSessionSchema.index({ groupId: 1, createdBy: 1, createRequestId: 1 }, { unique: true });

export const SplitSessionModel = model('SplitSession', splitSessionSchema);

export async function initSplitSessionStore(): Promise<void> {
  await SplitSessionModel.init();
}

export interface SplitSessionUnitRecord {
  unitId: string;
  description: string;
  amountCents: number;
  ownerId: Types.ObjectId | null;
}

export interface SplitSessionRecord {
  _id: Types.ObjectId;
  groupId: Types.ObjectId;
  createdBy: Types.ObjectId;
  createRequestId: string;
  description: string;
  amountCents: number;
  taxCents?: number;
  tipCents?: number;
  currency: string;
  paidBy: Types.ObjectId;
  units: SplitSessionUnitRecord[];
  status: 'open' | 'finalized';
  version: number;
  sequence: number;
  finalizedExpenseId?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}
