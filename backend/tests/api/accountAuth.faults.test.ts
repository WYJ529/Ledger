import request from 'supertest';
import { createApp } from '../../src/app';
import { hashToken } from '../../src/session';
import { mongoUserStore, UserModel } from '../../src/userStore';
import { memoryStores } from '../helpers/memoryStores';
import { registerAccount, required } from '../helpers/testUtils';

const account = { username: ' Sam_Lee ', password: 'correct horse', confirmPassword: 'correct horse' };

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());
const unavailable = (): Promise<never> => Promise.reject(new Error('Database unavailable'));

async function registered() {
  const stores = memoryStores();
  const app = createApp(stores);
  const res = await registerAccount(app, account);
  return { stores, app, token: res.body.token as string };
}

describe('Account auth & session fault injection', () => {
  test('recovers registration capacity at the rate-limit window boundary', async () => {
    const app = createApp(memoryStores());
    app.set('trust proxy', 1);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000000);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>(resolve => server.once('listening', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
      const register = async (index: number) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/auth/register`, {
          method: 'POST', headers: { 'X-Forwarded-For': `10.0.${Math.floor(index / 255)}.${index % 255}`, 'Content-Type': 'application/json' },
          body: '{}',
        });
        return { status: response.status, body: await response.json() };
      };
      for (let offset = 0; offset < 2000; offset += 20) {
        const batch = await Promise.all(Array.from({ length: 20 }, (_, i) => register(offset + i)));
        expect(batch.every(result => result.status === 400)).toBe(true);
      }
      expect(await register(2000)).toEqual({ status: 503, body: { error: 'Registration is busy. Please try again later.' } });
      clock.mockReturnValue(1600000);
      expect((await register(2000)).status).toBe(400);
    } finally {
      await new Promise<void>(resolve => server.close(() => { resolve(); }));
    }
  }, 60000);

  test('limits registrations from transports with partial address metadata', async () => {
    const app = createApp(memoryStores());
    Object.defineProperty(app.request, 'ip', { get: () => undefined });
    const server = app.listen(0, '127.0.0.1');
    server.prependListener('request', req => {
      if (req.headers['x-test-no-peer']) Object.defineProperty(req.socket, 'remoteAddress', { value: undefined });
    });
    try {
      for (const unknown of [false, true]) {
        for (let i = 0; i <= 30; i++) {
          const submission = request(server).post('/api/auth/register').send({});
          const response = await (unknown ? submission.set('x-test-no-peer', '1') : submission);
          expect(response.status).toBe(i === 30 ? 429 : 400);
        }
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => { resolve(); }));
    }
  });

  test('handles MongoDB insert error, scrypt failure, concurrent duplicate, and store outages', async () => {
    const stores = memoryStores();
    jest.spyOn(mongoUserStore, 'findByUsername').mockResolvedValueOnce(null);
    jest.spyOn(UserModel, 'create').mockRejectedValueOnce(new Error('write failed'));
    expect((await registerAccount(createApp({ users: mongoUserStore, sessions: stores.sessions }), account)).status).toBe(500);

    const crypto: typeof import('node:crypto') = jest.requireActual<typeof import('node:crypto')>('node:crypto');
    jest.spyOn(crypto, 'scrypt').mockImplementationOnce((_p, _s, _l, _o, cb) => { cb(new Error('hash failure'), Buffer.alloc(0)); });
    expect((await registerAccount(createApp(memoryStores()), account)).status).toBe(500);

    const raceStores = memoryStores();
    const create = raceStores.users.create.bind(raceStores.users);
    raceStores.users.create = async input => { await create(input); return create(input); };
    expect((await registerAccount(createApp(raceStores), account)).status).toBe(409);

    const offlineStores = memoryStores();
    jest.spyOn(offlineStores.users, 'create').mockRejectedValueOnce('database offline');
    const res = await registerAccount(createApp(offlineStores), account);
    expect(res.status).toBe(500);
    expect(res.body.error).not.toContain('database offline');
  });

  test.each(['legacy', 'scrypt$bad$8$1$c2FsdA==$a2V5', 'scrypt$0$8$1$c2FsdA==$a2V5'])(
    'rejects malformed stored password hash %#', async stored => {
      const { app, stores } = await registered();
      required(stores.userList[0]).passwordHash = stored;
      expect((await request(app).post('/api/auth/login').send(account)).status).toBe(401);
    });

  test('reports store failures on login, logout, and /me', async () => {
    const { app, token, stores } = await registered();
    stores.users.findByUsername = () => Promise.reject(new Error('connection refused at 10.0.0.5'));
    const loginRes = await request(app).post('/api/auth/login').send(account);
    expect(loginRes.status).toBe(500);
    expect(JSON.stringify(loginRes.body)).not.toContain('10.0.0.5');

    stores.sessions.delete = unavailable;
    expect((await request(app).post('/api/auth/logout').auth(token, { type: 'bearer' })).status).toBe(500);

    stores.sessions.find = unavailable;
    expect((await request(app).get('/api/users/me').auth(token, { type: 'bearer' })).status).toBe(500);
  });

  test('handles session version rotation, malformed user IDs, and deleted-user races', async () => {
    const { stores, app, token } = await registered();
    delete required(stores.sessionMap.get(hashToken(token))).sessionVersion;
    expect((await request(app).get('/api/users/me').auth(token, { type: 'bearer' })).status).toBe(200);
    required(stores.userList[0]).sessionVersion = 1;
    expect((await request(app).get('/api/users/me').auth(token, { type: 'bearer' })).status).toBe(401);

    const badIdStores = memoryStores();
    const badIdApp = createApp({ users: mongoUserStore, sessions: badIdStores.sessions });
    const badToken = 'malformed-account-id-session';
    jest.spyOn(badIdStores.sessions, 'find').mockResolvedValue({ userId: 'invalid-id', expiresAt: new Date(Date.now() + 60000) });
    const remove = jest.spyOn(badIdStores.sessions, 'delete');
    expect((await request(badIdApp).get('/api/users/me').auth(badToken, { type: 'bearer' })).status).toBe(401);
    expect(remove).toHaveBeenCalledWith(hashToken(badToken));

    const race = await registered();
    jest.spyOn(race.stores.sessions, 'find').mockResolvedValueOnce(required(race.stores.sessionMap.get(hashToken(race.token))));
    jest.spyOn(race.stores.users, 'findById').mockResolvedValueOnce(null);
    expect((await request(race.app).get('/api/users/me').auth(race.token, { type: 'bearer' })).status).toBe(401);
    expect(race.stores.sessionMap.size).toBe(0);
  });
});
