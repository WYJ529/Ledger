import request from 'supertest';
import { mongoUserStore, SessionModel, UserModel } from '../../src/userStore';
import { PASSWORD_MIN_LENGTH } from '../../src/validation';
import {
  passwordConfirmationCases, patAccount as account, registerAccount, required, requiredString, useAccountDatabase,
} from '../helpers/testUtils';

const db = useAccountDatabase('account-auth');

describe('POST /api/auth/register', () => {
  test('Limits registration attempts per client', async () => {
    for (let i = 0; i < 30; i++) expect((await request(db.app).post('/api/auth/register').send({})).status).toBe(400);
    const limited = await request(db.app).post('/api/auth/register').send(account);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.body.retryAfterSeconds).toBe(Number(limited.headers['retry-after']));
    expect(await UserModel.countDocuments()).toBe(0);
    expect(await SessionModel.countDocuments()).toBe(0);
  });

  test.each(passwordConfirmationCases)('Password confirmation: %s', async (_label, password, confirmPassword, status) => {
    const res = await request(db.app).post('/api/auth/register').send({ username: 'joy_tao', password, confirmPassword });
    expect(res.status).toBe(status);
    if (status === 400) expect(res.body.error).toBe('Passwords do not match.');
    else expect(res.body).toMatchObject({ user: { username: 'joy_tao' }, token: expect.any(String), expiresAt: expect.any(Number) });
    const expectedCount = status === 400 ? 0 : 1;
    expect(await UserModel.countDocuments()).toBe(expectedCount);
    expect(await SessionModel.countDocuments()).toBe(expectedCount);
  });

  test.each([
    [{ ...account, username: 'bad name' }, 'username'],
    [{ ...account, password: 'x'.repeat(PASSWORD_MIN_LENGTH - 1) }, 'at least 8'],
    [{ ...account, password: 'x'.repeat(129) }, 'at most 128'],
    [{ ...account, password: undefined }, 'password'],
    [{ ...account, username: '' }, 'name'],
    [{ ...account, username: 'x'.repeat(31) }, 'name'],
    [{ ...account, confirmPassword: undefined }, 'Passwords do not match'],
    [{ ...account, confirmPassword: 'different' }, 'Passwords do not match'],
  ])('Rejects invalid input %#', async (body, message) => {
    const res = await request(db.app).post('/api/auth/register').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain(message);
    expect(await UserModel.countDocuments()).toBe(0);
    expect(await SessionModel.countDocuments()).toBe(0);
  });

  test('Atomically accepts only one simultaneous registration for a normalized username', async () => {
    const results = await Promise.all(Array.from({ length: 3 }, (): request.Test => registerAccount(db.app, account)));
    expect(results.map(({ status }: { status: number }) => status).sort()).toEqual([201, 409, 409]);
    expect(await UserModel.countDocuments()).toBe(1);
    expect(await SessionModel.countDocuments()).toBe(1);
  });

  test('Allows multiple accounts without any email address', async () => {
    expect((await registerAccount(db.app, account)).status).toBe(201);
    expect((await registerAccount(db.app, { ...account, username: 'another' })).status).toBe(201);
    expect(await UserModel.countDocuments({ email: { $exists: false } })).toBe(2);
  });

  test('Stores the account and session in MongoDB', async () => {
    const res = await registerAccount(db.app, account);
    expect(res.status).toBe(201);
    const stored = required(await UserModel.findOne({ username: 'pat_kim' }).lean());
    expect(stored.passwordHash).toMatch(/^scrypt\$/);
    expect(stored.googleId).toBeUndefined();
    expect(stored).not.toHaveProperty('timeZone');
    expect(stored).not.toHaveProperty('defaultCurrency');
    expect(await SessionModel.countDocuments({ userId: stored._id })).toBe(1);
    expect(await SessionModel.countDocuments({ tokenHash: res.body.token })).toBe(0);
  });

  test('Enforces unique usernames', async () => {
    await registerAccount(db.app, account);
    const res = await request(db.app).post('/api/auth/register').send({ ...account, username: 'PAT_KIM' });
    expect(res.status).toBe(409);
    expect(await UserModel.countDocuments()).toBe(1);
  });
});

describe('POST /api/auth/login', () => {
  test('Limits login attempts per client', async () => {
    for (let i = 0; i < 60; i++) expect((await request(db.app).post('/api/auth/login').send({})).status).toBe(400);
    const limited = await request(db.app).post('/api/auth/login').send({});
    expect(limited.status).toBe(429);
    expect(typeof limited.body.error).toBe('string');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.body.retryAfterSeconds).toBe(Number(limited.headers['retry-after']));
    expect(await SessionModel.countDocuments()).toBe(0);
  });

  test.each([{}, { username: account.username }, { username: '!', password: 'password1' }, { username: account.username, password: 5 }])(
    'Rejects incomplete input %#', async body => {
      const res = await request(db.app).post('/api/auth/login').send(body);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Enter your username and password.' });
      expect(await UserModel.countDocuments()).toBe(0);
      expect(await SessionModel.countDocuments()).toBe(0);
    });

  test('Ignores retired fields in legacy records', async () => {
    const first = await registerAccount(db.app, account);
    expect(first.status).toBe(201);
    const stored = await UserModel.findOne({ username: 'pat_kim' }).lean();
    const legacy = { timeZone: 'Pacific/Kiritimati', defaultCurrency: 'JPY' };
    await UserModel.collection.updateOne({ _id: required(stored)._id }, { $set: legacy, $unset: { phoneNumber: '', avatarDataUrl: '', sessionVersion: '' } });
    const login = await request(db.app).post('/api/auth/login').send(account);
    expect(login.status).toBe(200);
    const auth = `Bearer ${login.body.token}`;
    const refreshed = await request(db.app).get('/api/users/me').set('Authorization', auth);
    expect(refreshed.status).toBe(200);
    const updated = await request(db.app).patch('/api/users/me').set('Authorization', auth).send({ displayName: 'Updated legacy account' });
    expect(updated.status).toBe(200);
    for (const user of [login.body.user, refreshed.body.user, updated.body.user, await mongoUserStore.findById(required(stored)._id.toString())]) {
      expect(user).not.toHaveProperty('timeZone');
      expect(user).not.toHaveProperty('defaultCurrency');
    }
    expect(updated.body.user.displayName).toBe('Updated legacy account');
    expect(await UserModel.collection.findOne({ username: 'pat_kim' })).toMatchObject(legacy);
  });

  test('Rejects a wrong password', async () => {
    await registerAccount(db.app, account);
    const res = await request(db.app).post('/api/auth/login').send({ username: account.username, password: 'wrong password' });
    expect(res.status).toBe(401);
    expect(await SessionModel.countDocuments()).toBe(1);
  });

  test('Rejects an oversized request body', async () => {
    expect((await request(db.app).post('/api/auth/login').send({ username: 'x'.repeat(20 * 1024) })).status).toBe(413);
  });
});

describe('GET /api/users/me & POST /api/auth/logout', () => {
  test('removes the session of a deleted account', async () => {
    const registered = await registerAccount(db.app, { username: 'former_user', password: 'good password' });
    expect(registered.status).toBe(201);
    await UserModel.deleteOne({ username: 'former_user' });
    const result = await request(db.app).get('/api/users/me').auth(requiredString(registered.body.token), { type: 'bearer' });
    expect(result.status).toBe(401);
    expect(result.headers['www-authenticate']).toBe('Bearer');
    expect(await SessionModel.countDocuments()).toBe(0);
  });

  test('Returns the stored account and ends session on logout', async () => {
    const created = await registerAccount(db.app, account);
    const auth = `Bearer ${created.body.token}`;
    const me = await request(db.app).get('/api/users/me').set('Authorization', auth);
    expect(me.status).toBe(200);
    expect(me.body.user).toMatchObject({ id: created.body.user.id, username: 'pat_kim', signInMethods: ['password'] });
    expect(JSON.stringify(me.body)).not.toContain('scrypt');
    expect(me.headers['cache-control']).toBe('no-store');
    expect((await request(db.app).post('/api/auth/logout').set('Authorization', auth)).status).toBe(204);
    expect((await request(db.app).get('/api/users/me').set('Authorization', auth)).status).toBe(401);
  });

  test('Requires a session', async () => {
    const res = await request(db.app).get('/api/users/me');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
  });
});
