import request from 'supertest';
import { createApp } from '../../src/app';
import { LedgerSaveConflictError, LedgerSaveModel, type LedgerSave, type LedgerSaveRecord, type LedgerSaveStore, type LedgerSaveSummary } from '../../src/ledgerSaveStore';
import { startSession } from '../../src/session';
import { mongoSessionStore, mongoUserStore, SessionModel, UserModel } from '../../src/userStore';
import { useIsolatedMongo } from './isolatedMongo';

export const saveSummary = ({ name, slot, revision, savedAt, deviceName, baseCurrency, recordCount }: LedgerSave): LedgerSaveSummary =>
  ({ ...(name === undefined ? {} : { name }), slot, revision, savedAt, deviceName, baseCurrency, recordCount });

/** A valid saved USD expense reported in CAD: 12.50 USD x 1.36 = 17.00 CAD. */
export function savedRecord(overrides: Partial<LedgerSaveRecord> = {}): LedgerSaveRecord {
  return {
    id: '7b0c2f3e-4d55-4b1a-9a43-0a6c2d7e9f10',
    input: { kind: 'expense', amount: '12.50', currency: 'USD', date: '2026-10-01', merchant: 'Corner Cafe', category: 'Food', notes: '' },
    amountMinor: 1250,
    fx: { baseCurrency: 'CAD', rate: '1.36', rateDate: '2026-10-01', source: 'Frankfurter (ECB)', convertedMinor: 1700 },
    source: 'manual', sourceFileName: '', revision: 1,
    createdAt: '2026-10-01T12:00:00.123456Z', updatedAt: '2026-10-01T12:00:00Z',
    ...overrides,
  };
}

export const saveBody = (replaces: number | null, records = [savedRecord()]) => ({
  deviceName: 'Pixel 9', baseCurrency: 'CAD', records, replaces,
});

export function useLedgerSaveFixture() {
  const app = createApp();
  let authorization = '';
  useIsolatedMongo('ledger-save-tests', [LedgerSaveModel, UserModel, SessionModel]);

  beforeEach(async () => {
    const user = await mongoUserStore.create({ email: 'saver@example.com', displayName: 'Saver' });
    authorization = `Bearer ${(await startSession(mongoSessionStore, user)).token}`;
  });

  const auth = () => authorization;
  const put = (slot: number, payload: object): request.Test => request(app)
    .put(`/api/ledger-saves/${slot}`).set('Authorization', authorization).send(payload);
  return { app, auth, put };
}

export async function otherAccount() {
  const other = await mongoUserStore.create({ email: 'other@example.com', displayName: 'Other' });
  return `Bearer ${(await startSession(mongoSessionStore, other)).token}`;
}

/** In-memory stand-in for the MongoDB ledger save collection, with the same revision checks. */
export function memoryLedgerSaves() {
  const saves = new Map<string, LedgerSave>();
  const key = (userId: string, slot: number) => `${userId}:${slot}`;
  const ledgerSaves: LedgerSaveStore = {
    list(userId) {
      return Promise.resolve([...saves.entries()].filter(([id]) => id.startsWith(`${userId}:`)).map(([, save]) => saveSummary(save))
        .sort((a, b) => a.slot - b.slot));
    },
    find(userId, slot) { return Promise.resolve(saves.get(key(userId, slot)) ?? null); },
    put(userId, slot, content, expectedRevision) {
      const existing = saves.get(key(userId, slot));
      if ((existing?.revision ?? null) !== expectedRevision) return Promise.reject(new LedgerSaveConflictError());
      const save = { slot, revision: (existing?.revision ?? 0) + 1, savedAt: new Date(), recordCount: content.records.length, ...content };
      saves.set(key(userId, slot), save);
      return Promise.resolve(saveSummary(save));
    },
    rename(userId, slot, name, expectedRevision) {
      const existing = saves.get(key(userId, slot));
      if (existing?.revision !== expectedRevision) return Promise.reject(new LedgerSaveConflictError());
      const save = { ...existing, name, revision: existing.revision + 1 };
      saves.set(key(userId, slot), save);
      return Promise.resolve(saveSummary(save));
    },
    delete(userId, slot, expectedRevision) {
      const existing = saves.get(key(userId, slot));
      if (existing && existing.revision !== expectedRevision) return Promise.reject(new LedgerSaveConflictError());
      saves.delete(key(userId, slot));
      return Promise.resolve();
    },
  };
  return { ledgerSaves, saves };
}
