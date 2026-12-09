import { EventEmitter } from 'node:events';
import type { SplitSessionRecord } from './splitSessionStore';

export interface SplitSessionUpdate {
  groupId: string;
  sequence: number;
  event: { groupId: string; sessionId: string; sequence: number; type: 'created' | 'claim' | 'unclaim' | 'finalized'; actorId: string };
  session: ReturnType<typeof splitSessionJson>;
}

/** Post-commit feed for the Socket.IO adapter. Listeners receive persisted state only. */
export const splitSessionEvents = new EventEmitter();

export function publishSplitSessionUpdate(
  session: SplitSessionRecord,
  type: SplitSessionUpdate['event']['type'],
  actorId: string,
): void {
  try {
    splitSessionEvents.emit('onGroupUpdated', {
      groupId: session.groupId.toString(),
      sequence: session.sequence,
      event: { groupId: session.groupId.toString(), sessionId: session._id.toString(), sequence: session.sequence, type, actorId },
      session: splitSessionJson(session),
    } satisfies SplitSessionUpdate);
  } catch {
    // Delivery is best-effort; REST snapshots remain authoritative.
  }
}

export function splitSessionJson(session: SplitSessionRecord) {
  return {
    id: session._id.toString(), groupId: session.groupId.toString(), description: session.description,
    amountCents: session.amountCents, taxCents: session.taxCents ?? 0, tipCents: session.tipCents ?? 0,
    currency: session.currency, paidBy: session.paidBy.toString(),
    units: session.units.map(unit => ({ unitId: unit.unitId, description: unit.description, amountCents: unit.amountCents,
      ownerId: unit.ownerId?.toString() ?? null })),
    status: session.status, version: session.version, sequence: session.sequence,
    finalizedExpenseId: session.finalizedExpenseId?.toString() ?? null,
    createdAt: session.createdAt.toISOString(), updatedAt: session.updatedAt.toISOString(),
  };
}
