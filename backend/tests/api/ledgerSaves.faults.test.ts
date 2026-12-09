import request from 'supertest';
import { createApp } from '../../src/app';
import { startSession } from '../../src/session';
import { MAX_SAVE_RECORDS } from '../../src/ledgerSaves';
import { LedgerSaveModel } from '../../src/ledgerSaveStore';
import { memoryStores } from '../helpers/memoryStores';
import { memoryLedgerSaves, savedRecord } from '../helpers/ledgerSaves';

async function setup() {
  const stores = memoryStores();
  const { ledgerSaves, saves } = memoryLedgerSaves();
  const app = createApp({ ...stores, ledgerSaves });
  const owner = await stores.users.create({ email: 'saver@example.com', displayName: 'Saver' });
  const other = await stores.users.create({ email: 'other@example.com', displayName: 'Other' });
  const auth = `Bearer ${(await startSession(stores.sessions, owner)).token}`;
  const otherAuth = `Bearer ${(await startSession(stores.sessions, other)).token}`;
  return { app, auth, otherAuth, saves, ledgerSaves };
}

const body = (overrides: Record<string, unknown> = {}) =>
  ({ deviceName: '  Pixel   9 ', baseCurrency: 'CAD', records: [savedRecord()], replaces: null, ...overrides });
const record = savedRecord();
const silenceErrors = () => jest.spyOn(console, 'error').mockImplementation(() => undefined);
afterEach(() => jest.restoreAllMocks());

describe('Ledger saves validation & fault injection', () => {
  test('lists unnamed summaries and handles incompatible account IDs', async () => {
    const { app, auth, ledgerSaves } = await setup();
    jest.spyOn(ledgerSaves, 'list').mockResolvedValueOnce([{
      slot: 2, revision: 1, savedAt: new Date(), deviceName: 'Pixel', baseCurrency: 'CAD', recordCount: 0,
    }]);
    const result = await request(app).get('/api/ledger-saves').set('Authorization', auth);
    expect(result.status).toBe(200);
    expect(result.body.slots).toEqual([expect.objectContaining({ slot: 2, name: '' })]);

    const stores = memoryStores();
    const user = await stores.users.create({ displayName: 'Legacy' });
    const { token } = await startSession(stores.sessions, user);
    const mongoApp = createApp(stores);
    expect((await request(mongoApp).get('/api/ledger-saves').auth(token, { type: 'bearer' })).body).toEqual({ slots: [] });
    expect((await request(mongoApp).get('/api/ledger-saves/1').auth(token, { type: 'bearer' })).status).toBe(404);
  });

  test('hides another account\'s save slot on read and delete', async () => {
    const { app, auth, otherAuth } = await setup();
    await request(app).put('/api/ledger-saves/1').set('Authorization', auth).send(body());
    expect((await request(app).get('/api/ledger-saves/1').set('Authorization', otherAuth)).status).toBe(404);
    expect((await request(app).delete('/api/ledger-saves/1?revision=1').set('Authorization', otherAuth)).status).toBe(204);
    expect((await request(app).get('/api/ledger-saves/1').set('Authorization', auth)).status).toBe(200);
  });

  test.each(['0', '4', 'one', '1.0', '11'])('rejects invalid slot %s on get and put', async slot => {
    const { app, auth, saves } = await setup();
    expect((await request(app).get(`/api/ledger-saves/${slot}`).set('Authorization', auth)).status).toBe(400);
    expect((await request(app).put(`/api/ledger-saves/${slot}`).set('Authorization', auth).send(body())).status).toBe(400);
    expect(saves.size).toBe(0);
  });

  test.each([
    ['an unknown body field', body({ owner: 'someone' })],
    ['an unsupported reporting currency', body({ baseCurrency: 'XYZ' })],
    ['a missing record list', body({ records: undefined })],
    ['an invalid replaced revision', body({ replaces: 0 })],
    ['an unknown record field', body({ records: [{ ...record, extra: true }] })],
    ['a non-object transaction input', body({ records: [savedRecord({ input: null as never })] })],
    ['a different reporting currency', body({ records: [savedRecord({ fx: { ...record.fx, baseCurrency: 'USD' } })] })],
    ['an unknown source', body({ records: [savedRecord({ source: 'bank' })] })],
    ['an invalid revision', body({ records: [savedRecord({ revision: 0 })] })],
    ['duplicate identifiers', body({ records: [record, record] })],
    ['too many transactions', body({ records: Array.from({ length: MAX_SAVE_RECORDS + 1 }, () => record) })],
  ])('rejects a save with %s', async (_case, payload) => {
    const { app, auth, saves } = await setup();
    const res = await request(app).put('/api/ledger-saves/1').set('Authorization', auth).send(payload);
    expect(res.status).toBe(400);
    expect(saves.size).toBe(0);
  });

  test.each([{ revision: 1 }, { name: 'Trip', revision: 1, owner: 'x' }, { name: ' ', revision: 1 }, { name: 'Trip' }, { name: 'Trip', revision: 0 }])(
    'rejects invalid rename %#', async payload => {
      const { app, auth } = await setup();
      await request(app).put('/api/ledger-saves/1').set('Authorization', auth).send(body());
      expect((await request(app).patch('/api/ledger-saves/1').set('Authorization', auth).send(payload)).status).toBe(400);
    });

  test.each(['', '?revision=0', '?revision=abc'])('rejects delete without valid revision (%p)', async query => {
    const { app, auth } = await setup();
    expect((await request(app).delete(`/api/ledger-saves/1${query}`).set('Authorization', auth)).status).toBe(400);
  });

  test('reports MongoDB insert failure and store failures across list/find/put/rename/delete', async () => {
    silenceErrors();
    const stores = memoryStores();
    const user = await stores.users.create({ displayName: 'Saver' });
    const { token } = await startSession(stores.sessions, user);
    jest.spyOn(LedgerSaveModel, 'create').mockRejectedValueOnce(new Error('database unavailable'));
    expect((await request(createApp(stores)).put('/api/ledger-saves/1').auth(token, { type: 'bearer' }).send(body())).status).toBe(500);

    const { app, auth, ledgerSaves } = await setup();
    await request(app).put('/api/ledger-saves/1').set('Authorization', auth).send(body());
    const fail = () => Promise.reject(new Error('Database unavailable'));
    jest.spyOn(ledgerSaves, 'list').mockImplementationOnce(fail);
    expect((await request(app).get('/api/ledger-saves').set('Authorization', auth)).status).toBe(500);
    jest.spyOn(ledgerSaves, 'find').mockImplementationOnce(fail);
    expect((await request(app).get('/api/ledger-saves/1').set('Authorization', auth)).status).toBe(500);
    jest.spyOn(ledgerSaves, 'put').mockImplementationOnce(fail);
    expect((await request(app).put('/api/ledger-saves/1').set('Authorization', auth).send(body({ replaces: 1 }))).status).toBe(500);
    jest.spyOn(ledgerSaves, 'rename').mockImplementationOnce(fail);
    expect((await request(app).patch('/api/ledger-saves/1').set('Authorization', auth).send({ name: 'Trip', revision: 1 })).status).toBe(500);
    jest.spyOn(ledgerSaves, 'delete').mockImplementationOnce(fail);
    expect((await request(app).delete('/api/ledger-saves/1?revision=1').set('Authorization', auth)).status).toBe(500);

    delete ledgerSaves.rename;
    expect((await request(app).patch('/api/ledger-saves/1').set('Authorization', auth).send({ name: 'Trip', revision: 1 })).status).toBe(500);
  });
});
