import { Router } from 'express';
import { isSupportedCurrencyCode } from './currencies';
import {
  LEDGER_SAVE_SLOTS, mongoLedgerSaveStore,
  type LedgerSaveContent, type LedgerSaveRecord, type LedgerSaveStore, type LedgerSaveSummary,
} from './ledgerSaveStore';
import { requireSession, type AuthenticatedLocals } from './session';
import type { SessionStore, UserStore } from './userStore';

/** A save holds the whole ledger, so the cap bounds both the request body and the MongoDB document. */
export const MAX_SAVE_RECORDS = 5000;
const RECORD_FIELDS = ['id', 'input', 'amountMinor', 'fx', 'source', 'sourceFileName', 'revision', 'createdAt', 'updatedAt'];
const FX_FIELDS = ['baseCurrency', 'rate', 'rateDate', 'source', 'convertedMinor'];
const SOURCES = new Set(['manual', 'csv', 'receipt', 'group']);
const INVALID_SAVE_NAME = 'Enter a save name of 1–40 characters.';

class SaveInputError extends Error {}

function hasOnly(value: unknown, fields: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => fields.includes(key));
}

function saveRecord(value: unknown, baseCurrency: string): LedgerSaveRecord {
  if (!hasOnly(value, RECORD_FIELDS) || !hasOnly(value.fx, FX_FIELDS) || !value.input || typeof value.input !== 'object' || Array.isArray(value.input)) {
    throw new SaveInputError('Saved transactions have unsupported fields.');
  }
  const id = typeof value.id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value.id) ? value.id : '';
  if (!id || value.fx.baseCurrency !== baseCurrency || typeof value.source !== 'string' || !SOURCES.has(value.source)) {
    throw new SaveInputError('A saved transaction is invalid.');
  }
  if (!Number.isSafeInteger(value.amountMinor) || !Number.isSafeInteger(value.fx.convertedMinor) || !Number.isSafeInteger(value.revision) || (value.revision as number) < 1) {
    throw new SaveInputError('A saved transaction has invalid numeric fields.');
  }
  return value as unknown as LedgerSaveRecord;
}

function saveName(value: unknown): string | null {
  const name = typeof value === 'string' ? value.trim() : '';
  return name.length >= 1 && name.length <= 40 ? name : null;
}

function saveContent(body: unknown): { content: LedgerSaveContent; replaces: number | null } {
  if (!hasOnly(body, ['name', 'deviceName', 'baseCurrency', 'records', 'replaces'])) throw new SaveInputError('Provide a valid ledger save.');
  const { baseCurrency, records, replaces } = body;
  const name = body.name === undefined ? '' : saveName(body.name);
  if (name === null) throw new SaveInputError(INVALID_SAVE_NAME);
  if (!isSupportedCurrencyCode(baseCurrency)) throw new SaveInputError('Choose a supported reporting currency.');
  if (replaces !== null && (!Number.isSafeInteger(replaces) || (replaces as number) < 1)) throw new SaveInputError('Provide the save being replaced.');
  if (!Array.isArray(records) || records.length > MAX_SAVE_RECORDS) {
    throw new SaveInputError(`A save can hold at most ${MAX_SAVE_RECORDS} transactions.`);
  }
  const deviceName = typeof body.deviceName === 'string' ? body.deviceName.trim().replace(/\s+/gu, ' ').slice(0, 60) : '';
  const saved = records.map(record => saveRecord(record, baseCurrency));
  if (new Set(saved.map(record => record.id)).size !== saved.length) throw new SaveInputError('Saved transaction identifiers must be unique.');
  return { content: { name, deviceName: deviceName || 'Android device', baseCurrency, records: saved }, replaces: replaces as number | null };
}

function slotParam(value: unknown): number | null {
  const slot = typeof value === 'string' && /^\d$/.test(value) ? Number(value) : NaN;
  return (LEDGER_SAVE_SLOTS as readonly number[]).includes(slot) ? slot : null;
}

function summaryJson(save: LedgerSaveSummary) {
  return { name: save.name ?? '', slot: save.slot, revision: save.revision, savedAt: save.savedAt.toISOString(), deviceName: save.deviceName,
    baseCurrency: save.baseCurrency, recordCount: save.recordCount };
}

/** Three manual cloud save slots per account; each slot holds one complete ledger snapshot. */
export function ledgerSavesRouter(users: UserStore, sessions: SessionStore, store: LedgerSaveStore = mongoLedgerSaveStore): Router {
  const router = Router();
  router.use(requireSession(users, sessions));
  router.get('/', async (_req, res) => {
    const { user } = res.locals as AuthenticatedLocals;
    res.json({ slots: (await store.list(user.id)).map(summaryJson) });
  });
  router.get('/:slot', async (req, res) => {
    const slot = slotParam(req.params.slot);
    if (slot === null) { res.status(400).json({ error: 'Choose save slot 1, 2 or 3.' }); return; }
    const { user } = res.locals as AuthenticatedLocals;
    const save = await store.find(user.id, slot);
    if (!save) { res.status(404).json({ error: 'This save slot is empty.' }); return; }
    res.json({ save: { ...summaryJson(save), records: save.records } });
  });
  router.put('/:slot', async (req, res) => {
    const slot = slotParam(req.params.slot);
    if (slot === null) { res.status(400).json({ error: 'Choose save slot 1, 2 or 3.' }); return; }
    let input;
    try { input = saveContent(req.body); }
    catch (error) {
      if (!(error instanceof SaveInputError)) throw error;
      res.status(400).json({ error: error.message }); return;
    }
    const { user } = res.locals as AuthenticatedLocals;
    res.json({ save: summaryJson(await store.put(user.id, slot, input.content, input.replaces)) });
  });
  router.patch('/:slot', async (req, res) => {
    const slot = slotParam(req.params.slot);
    const revision: unknown = req.body?.revision;
    const name = hasOnly(req.body, ['name', 'revision']) ? saveName(req.body.name) : null;
    if (name === null) { res.status(400).json({ error: INVALID_SAVE_NAME }); return; }
    if (slot === null || !Number.isSafeInteger(revision) || (revision as number) < 1) { res.status(400).json({ error: 'Choose a save slot and its current revision.' }); return; }
    const { user } = res.locals as AuthenticatedLocals;
    if (!store.rename) throw new Error('Save renaming is unavailable.');
    res.json({ save: summaryJson(await store.rename(user.id, slot, name, revision as number)) });
  });
  router.delete('/:slot', async (req, res) => {
    const slot = slotParam(req.params.slot);
    const revision = typeof req.query.revision === 'string' && /^\d{1,15}$/.test(req.query.revision) ? Number(req.query.revision) : 0;
    if (slot === null || revision < 1) { res.status(400).json({ error: 'Choose a save slot and the save to delete.' }); return; }
    const { user } = res.locals as AuthenticatedLocals;
    await store.delete(user.id, slot, revision);
    res.status(204).end();
  });
  return router;
}
