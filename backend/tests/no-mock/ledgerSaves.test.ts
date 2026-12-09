import request from 'supertest';
import { LedgerSaveModel, mongoLedgerSaveStore } from '../../src/ledgerSaveStore';
import { UserModel } from '../../src/userStore';
import { requiredString } from '../helpers/required';
import { otherAccount, saveBody, savedSlots, useLedgerSaveFixture } from '../helpers/ledgerSaveFixture';
import { savedRecord } from '../helpers/ledgerSaves';
import { testsRejectInvalidSessions } from '../helpers/sessionRejection';

const { app, auth, put } = useLedgerSaveFixture();

// Interface GET /api/ledger-saves
describe('Unmocked: GET /api/ledger-saves', () => {
  testsRejectInvalidSessions((): request.Test => request(app).get('/api/ledger-saves'), auth, savedSlots);

  // Input: list after saving slot 3, then list from another account
  // Expected status code: 200
  // Expected behavior: lists only this account's slot summaries, never transaction records
  // Expected output: { slots: [summary] } for the owner and { slots: [] } for the other account
  test('Lists slot summaries for the signed-in account only', async () => {
    const saved = await put(3, saveBody(null));
    const listed = await request(app).get('/api/ledger-saves').set('Authorization', auth());
    expect(listed.status).toBe(200);
    expect(listed.body.slots).toEqual([saved.body.save]);
    expect(JSON.stringify(listed.body)).not.toContain('Corner Cafe');
    expect((await request(app).get('/api/ledger-saves').set('Authorization', await otherAccount())).body).toEqual({ slots: [] });
  });
});

// Interface GET /api/ledger-saves/:slot
describe('Unmocked: GET /api/ledger-saves/:slot', () => {

  // Input: stored slot from a client that omitted its optional name and records.
  // Expected status code: 200.
  // Expected behavior: restore an empty ledger with the original revision.
  // Expected output: empty name and records.
  test('restores an older empty slot', async () => {
    const owner = await UserModel.findOne().orFail();
    const summary = await mongoLedgerSaveStore.put(requiredString(owner.id), 1, { deviceName: 'Pixel', baseCurrency: 'CAD', records: [] }, null);
    expect(summary.name).toBe('');
    await LedgerSaveModel.updateOne({ slot: 1 }, { $unset: { name: '', records: '' } });
    const response = await request(app).get('/api/ledger-saves/1').set('Authorization', auth());
    expect(response.status).toBe(200);
    expect(response.body.save).toMatchObject({ name: '', records: [], revision: 1 });
  });

  testsRejectInvalidSessions((): request.Test => request(app).get('/api/ledger-saves/1'), auth, savedSlots);

  // Input: restore slot 3 after saving one record, and an empty slot 2
  // Expected status code: 200 for slot 3, 404 for slot 2
  // Expected behavior: the stored records are returned exactly as saved
  // Expected output: { save } containing records equal to the saved record
  test('Restores the saved records', async () => {
    await put(3, saveBody(null));
    const restored = await request(app).get('/api/ledger-saves/3').set('Authorization', auth());
    expect(restored.status).toBe(200);
    expect(restored.body.save.records).toEqual([savedRecord()]);
    expect((await request(app).get('/api/ledger-saves/2').set('Authorization', auth())).status).toBe(404);
  });
});

// Interface PUT /api/ledger-saves/:slot
describe('Unmocked: PUT /api/ledger-saves/:slot', () => {

  // Input: invalid nested transaction data and valid, missing optional legacy fields.
  // Expected status code: 400 for invalid records and 200 for the legacy save.
  // Expected behavior: reject an entire invalid save and supply defaults for optional fields.
  // Expected output: the specific validation error or the normalized, persisted save.
  test('validates transaction details and normalizes old device records', async () => {
    const record = savedRecord();
    for (const [input, error] of [
      [null, 'object'], [{ ...record.input, extra: '' }, 'Unsupported'],
      [{ ...record.input, merchant: 5 }, 'must be text'], [{ ...record.input, currency: 'ZZZ' }, 'Currency'],
      [{ ...record.input, merchant: 'x'.repeat(121) }, '120 characters'],
      [{ ...record.input, notes: 'x'.repeat(1001) }, '1000 characters'],
    ] as const) {
      const response = await put(1, { ...saveBody(null), records: [{ ...record, input }] });
      expect(response.status).toBe(400);
      expect(response.body.error).toContain(error);
    }
    for (const rate of ['0', '9999999999999999999999']) {
      const response = await put(1, { ...saveBody(null), records: [{ ...record, fx: { ...record.fx, rate } }] });
      expect(response.status).toBe(400);
      expect(response.body.error).toContain('exchange rate');
    }
    expect(await LedgerSaveModel.countDocuments()).toBe(0);
    const response = await put(1, { ...saveBody(null), deviceName: undefined, records: [
      { ...record, input: { ...record.input, notes: undefined }, sourceFileName: undefined },
    ] });
    expect(response.status).toBe(200);
    expect(response.body.save.deviceName).toBe('Android device');
    const restored = await request(app).get('/api/ledger-saves/1').set('Authorization', auth());
    expect(restored.body.save.records).toEqual([record]);
  });

  testsRejectInvalidSessions((): request.Test => request(app).put('/api/ledger-saves/1').send(saveBody(null)), auth, savedSlots);

  // Input: save to an empty slot without a name, then overwrite revision 1 with no records
  // Expected status code: 200 for both
  // Expected behavior: a nameless save gets an empty name; overwriting advances the revision
  // Expected output: { save } with revision 1 and name "", then revision 2 and recordCount 0
  test('Stores and overwrites a slot', async () => {
    const saved = await put(3, saveBody(null));
    expect(saved.status).toBe(200);
    expect(saved.body.save).toMatchObject({ slot: 3, revision: 1, name: '', recordCount: 1 });
    const replaced = await put(3, saveBody(1, []));
    expect(replaced.body.save).toMatchObject({ revision: 2, recordCount: 0 });
  });

  // Input: save name with surrounding spaces
  // Expected status code: 200
  // Expected behavior: the name is trimmed before it is stored
  // Expected output: { save } with name "Trip"
  test('Trims a supplied save name', async () => {
    const saved = await put(1, { ...saveBody(null), name: '  Trip  ' });
    expect(saved.status).toBe(200);
    expect(saved.body.save.name).toBe('Trip');
  });

  // Input: empty, blank, 41-character, numeric or null save name
  // Expected status code: 400
  // Expected behavior: nothing is stored
  // Expected output: error message
  test.each(['', '  ', 'x'.repeat(41), 42, null])('Rejects invalid supplied save name %p', async name => {
    expect((await put(1, { ...saveBody(null), name })).status).toBe(400);
    expect(await LedgerSaveModel.countDocuments()).toBe(0);
  });
});
