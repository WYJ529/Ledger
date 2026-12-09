import request from 'supertest';
import { SessionModel, UserModel } from '../../src/userStore';
import { registerAccount, useAccountDatabase } from '../helpers/testUtils';

// The real Google verifier and MongoDB stores. No mocked components: a forged token must fail verification.
const db = useAccountDatabase('google-auth-test');
const originalClientId = process.env.GOOGLE_CLIENT_ID;
const credentials = { username: 'joy_tao', password: 'long password', confirmPassword: 'long password' };
beforeEach(() => { process.env.GOOGLE_CLIENT_ID = 'test-web-client.apps.googleusercontent.com'; });
afterAll(() => {
  if (originalClientId === undefined) delete process.env.GOOGLE_CLIENT_ID; else process.env.GOOGLE_CLIENT_ID = originalClientId;
});

const withForgedToken = (path: string, extra: object = {}): request.Test =>
  request(db.app).post(path).send({ idToken: 'forged.token.value', ...extra });
const storedCounts = async () => [await UserModel.countDocuments(), await SessionModel.countDocuments()];

describe('Unmocked: POST /api/auth/google', () => {
  test('Rejects a forged ID token', async () => {
    expect((await withForgedToken('/api/auth/google')).status).toBe(401);
    expect(await storedCounts()).toEqual([0, 0]);
  });

  test('Reports missing OAuth configuration', async () => {
    delete process.env.GOOGLE_CLIENT_ID;
    const res = await withForgedToken('/api/auth/google');
    expect(res.status).toBe(503);
    expect(typeof res.body.error).toBe('string');
  });
});

describe('Unmocked: POST /api/auth/google/register', () => {
  test('Rejects a forged ID token without creating an account', async () => {
    const res = await withForgedToken('/api/auth/google/register', credentials);
    expect(res.status).toBe(401);
    expect(await storedCounts()).toEqual([0, 0]);
  });
});

describe('Unmocked: POST /api/auth/google/link', () => {
  test('Rejects a forged ID token without linking', async () => {
    await registerAccount(db.app, credentials);
    expect((await withForgedToken('/api/auth/google/link', credentials)).status).toBe(401);
    expect((await UserModel.findOne({ username: 'joy_tao' }).lean())?.googleId).toBeUndefined();
    expect(await storedCounts()).toEqual([1, 1]);
  });
});
