import request from 'supertest';
import { LedgerSaveModel, mongoLedgerSaveStore } from '../../src/ledgerSaveStore';
import { UserModel } from '../../src/userStore';
import { otherAccount, saveBody, savedRecord, useLedgerSaveFixture } from '../helpers/ledgerSaves';
import { requiredString } from '../helpers/testUtils';

const { app, auth, put } = useLedgerSaveFixture();

describe('GET /api/ledger-saves', () => {
  test('Lists slot summaries for the signed-in account only', async () => {
    const saved = await put(3, saveBody(null));
    const listed = await request(app).get('/api/ledger-saves').set('Authorization', auth());
    expect(listed.status).toBe(200);
    expect(listed.body.slots).toEqual([saved.body.save]);
    expect(JSON.stringify(listed.body)).not.toContain('Corner Cafe');
    expect((await request(app).get('/api/ledger-saves').set('Authorization', await otherAccount())).body).toEqual({ slots: [] });
  });
});

describe('GET /api/ledger-saves/:slot', () => {
  test('restores an older empty slot', async () => {
    const owner = await UserModel.findOne().orFail();
    const summary = await mongoLedgerSaveStore.put(requiredString(owner.id), 1, { deviceName: 'Pixel', baseCurrency: 'CAD', records: [] }, null);
    expect(summary.name).toBe('');
    await LedgerSaveModel.updateOne({ slot: 1 }, { $unset: { name: '', records: '' } });
    const response = await request(app).get('/api/ledger-saves/1').set('Authorization', auth());
    expect(response.status).toBe(200);
    expect(response.body.save).toMatchObject({ name: '', records: [], revision: 1 });
  });

  test('Restores the saved records', async () => {
    await put(3, saveBody(null));
    const restored = await request(app).get('/api/ledger-saves/3').set('Authorization', auth());
    expect(restored.status).toBe(200);
    expect(restored.body.save.records).toEqual([savedRecord()]);
    expect((await request(app).get('/api/ledger-saves/2').set('Authorization', auth())).status).toBe(404);
  });
});

describe('PUT /api/ledger-saves/:slot', () => {
  test('rejects invalid record envelopes and defaults missing device name', async () => {
    const record = savedRecord();
    for (const bad of [{ ...record, input: null }, { ...record, fx: { ...record.fx, baseCurrency: 'USD' } }, { ...record, revision: 0 }]) {
      expect((await put(1, { ...saveBody(null), records: [bad] })).status).toBe(400);
    }
    expect(await LedgerSaveModel.countDocuments()).toBe(0);
    const response = await put(1, { ...saveBody(null), deviceName: undefined, records: [record] });
    expect(response.status).toBe(200);
    expect(response.body.save.deviceName).toBe('Android device');
    const restored = await request(app).get('/api/ledger-saves/1').set('Authorization', auth());
    expect(restored.body.save.records).toEqual([record]);
  });

  test('Stores and overwrites a slot', async () => {
    const saved = await put(3, saveBody(null));
    expect(saved.status).toBe(200);
    expect(saved.body.save).toMatchObject({ slot: 3, revision: 1, name: '', recordCount: 1 });
    const replaced = await put(3, saveBody(1, []));
    expect(replaced.body.save).toMatchObject({ revision: 2, recordCount: 0 });
  });

  test('Trims a supplied save name', async () => {
    const saved = await put(1, { ...saveBody(null), name: '  Trip  ' });
    expect(saved.status).toBe(200);
    expect(saved.body.save.name).toBe('Trip');
  });

  test.each(['', '  ', 'x'.repeat(41), 42, null])('Rejects invalid supplied save name %p', async name => {
    expect((await put(1, { ...saveBody(null), name })).status).toBe(400);
    expect(await LedgerSaveModel.countDocuments()).toBe(0);
  });

  test('Lets exactly one of two devices fill the same empty slot', async () => {
    const results = await Promise.all([put(1, saveBody(null)), put(1, saveBody(null))]);
    expect(results.map(({ status }: { status: number }) => status).sort()).toEqual([200, 409]);
    expect(await LedgerSaveModel.countDocuments({ slot: 1 })).toBe(1);
  });

  test('Lets exactly one of two devices overwrite the same revision', async () => {
    await put(2, saveBody(null));
    const results = await Promise.all([put(2, saveBody(1, [])), put(2, saveBody(1, [savedRecord()]))]);
    expect(results.map(({ status }: { status: number }) => status).sort()).toEqual([200, 409]);
    const listed = await request(app).get('/api/ledger-saves').set('Authorization', auth());
    expect(listed.body.slots).toEqual([expect.objectContaining({ slot: 2, revision: 2 })]);
  });
});

describe('PATCH /api/ledger-saves/:slot', () => {
  test('Renames atomically and only for the owning account', async () => {
    const saved = await put(1, { ...saveBody(null), name: 'Trip' });
    const renamed = await request(app).patch('/api/ledger-saves/1').set('Authorization', auth()).send({ name: ' Summer ', revision: 1 });
    expect(renamed.status).toBe(200);
    expect(renamed.body.save).toEqual({ ...saved.body.save, name: 'Summer', revision: 2 });
    expect((await request(app).get('/api/ledger-saves/1').set('Authorization', auth())).body.save.records).toEqual([savedRecord()]);
    expect((await request(app).patch('/api/ledger-saves/1').set('Authorization', auth()).send({ name: 'Stale', revision: 1 })).status).toBe(409);
    const foreign = await request(app).patch('/api/ledger-saves/1').set('Authorization', await otherAccount()).send({ name: 'Foreign', revision: 2 });
    expect(foreign.status).toBe(409);
    expect((await request(app).get('/api/ledger-saves').set('Authorization', auth())).body.slots[0].name).toBe('Summer');
  });

  test('Accepts a 40-character name', async () => {
    await put(1, saveBody(null));
    const res = await request(app).patch('/api/ledger-saves/1').set('Authorization', auth()).send({ name: 'x'.repeat(40), revision: 1 });
    expect(res.status).toBe(200);
    expect(res.body.save.name).toBe('x'.repeat(40));
  });
});

describe('DELETE /api/ledger-saves/:slot', () => {
  test('Deletes a slot only at its current revision', async () => {
    await put(3, saveBody(null));
    await put(3, saveBody(1, []));
    expect((await request(app).delete('/api/ledger-saves/3?revision=1').set('Authorization', auth())).status).toBe(409);
    expect((await request(app).delete('/api/ledger-saves/3?revision=2').set('Authorization', auth())).status).toBe(204);
    expect(await LedgerSaveModel.countDocuments()).toBe(0);
  });
});
