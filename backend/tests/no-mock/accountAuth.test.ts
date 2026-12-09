import request from 'supertest';
import { SessionModel, UserModel } from '../../src/userStore';
import { PASSWORD_MIN_LENGTH } from '../../src/validation';
import { passwordConfirmationCases } from '../helpers/passwordConfirmation';
import { required } from '../helpers/required';
import { registerAccount } from '../helpers/registration';
import { patAccount as account, useAccountDatabase } from '../helpers/accountDatabase';

const db = useAccountDatabase('ledger-test');

// Interface POST /api/auth/register
describe('Unmocked: POST /api/auth/register', () => {
  // Input: 30 invalid registrations from one client, then a valid one
  // Expected status code: 400 thirty times, then 429
  // Expected behavior: registration attempts are rate-limited per client
  // Expected output: Retry-After header equal to retryAfterSeconds in the body
  test('Limits registration attempts per client', async () => {
    for (let i = 0; i < 30; i++) expect((await request(db.app).post('/api/auth/register').send({})).status).toBe(400);
    const limited = await request(db.app).post('/api/auth/register').send(account);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.body.retryAfterSeconds).toBe(Number(limited.headers['retry-after']));
    expect(await UserModel.countDocuments()).toBe(0);
    expect(await SessionModel.countDocuments()).toBe(0);
  });

  // Input: password and confirmation pairs that differ in type, length, bytes or Unicode form
  // Expected status code: 400 for every mismatch, 201 for exact matches
  // Expected behavior: confirmation is compared exactly; nothing is stored on mismatch
  // Expected output: { error: "Passwords do not match." } on mismatch; { user, token, expiresAt } on success
  test.each(passwordConfirmationCases)('Password confirmation: %s', async (_label, password, confirmPassword, status) => {
    const res = await request(db.app).post('/api/auth/register').send({ username: 'joy_tao', password, confirmPassword });
    expect(res.status).toBe(status);
    if (status === 400) expect(res.body.error).toBe('Passwords do not match.');
    else expect(res.body).toMatchObject({ user: { username: 'joy_tao' }, token: expect.any(String), expiresAt: expect.any(Number) });
    const expectedCount = status === 400 ? 0 : 1;
    expect(await UserModel.countDocuments()).toBe(expectedCount);
    expect(await SessionModel.countDocuments()).toBe(expectedCount);
  });

  // Input: invalid username, short/long/missing password, or a missing/different confirmation
  // Expected status code: 400
  // Expected behavior: nothing is stored
  // Expected output: error naming the problem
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

  // Input: three simultaneous registrations for the same username
  // Expected status code: one 201, two 409
  // Expected behavior: the unique index admits exactly one account and one session
  // Expected output: session token for the winner; error message for the others
  test('Atomically accepts only one simultaneous registration for a normalized username', async () => {
    const results = await Promise.all(Array.from({ length: 3 }, (): request.Test => registerAccount(db.app, account)));
    expect(results.map(({ status }: { status: number }) => status).sort()).toEqual([201, 409, 409]);
    expect(await UserModel.countDocuments()).toBe(1);
    expect(await SessionModel.countDocuments()).toBe(1);
  });

  // Input: two registrations with different usernames and no email address
  // Expected status code: 201 for both
  // Expected behavior: the sparse email index allows several email-free accounts
  // Expected output: two created accounts
  test('Allows multiple accounts without any email address', async () => {
    expect((await registerAccount(db.app, account)).status).toBe(201);
    expect((await registerAccount(db.app, { ...account, username: 'another' })).status).toBe(201);
    expect(await UserModel.countDocuments({ email: { $exists: false } })).toBe(2);
  });

  // Input: valid new username, password and confirmation
  // Expected status code: 201
  // Expected behavior: user is stored with a scrypt hash; only the token hash of the session is stored
  // Expected output: { user, token, expiresAt }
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

  // Input: the same username registered again in a different case
  // Expected status code: 409
  // Expected behavior: the unique username index rejects the duplicate; one account remains
  // Expected output: error message
  test('Enforces unique usernames', async () => {
    await registerAccount(db.app, account);
    const res = await request(db.app).post('/api/auth/register').send({ ...account, username: 'PAT_KIM' });
    expect(res.status).toBe(409);
    expect(await UserModel.countDocuments()).toBe(1);
  });

  test('Permits multiple email-free accounts', async () => {
    expect((await registerAccount(db.app, account)).status).toBe(201);
    expect((await registerAccount(db.app, { ...account, username: 'another' })).status).toBe(201);
  });
});
