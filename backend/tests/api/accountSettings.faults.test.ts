import request from 'supertest';
import { createApp } from '../../src/app';
import { startSession } from '../../src/session';
import { DuplicateAccountError, mongoUserStore, UserModel } from '../../src/userStore';
import { memoryStores } from '../helpers/memoryStores';
import { registerAccount, required } from '../helpers/testUtils';

const original = { username: 'profile', password: 'original password', displayName: 'Profile User' };
async function setup() {
  const stores = memoryStores();
  const app = createApp(stores);
  const created = await registerAccount(app, original);
  const auth = `Bearer ${created.body.token}`;
  return { stores, app, auth };
}
const patch = (app: ReturnType<typeof createApp>, auth: string, body: object): request.Test =>
  request(app).patch('/api/users/me').set('Authorization', auth).send(body);
const login = (app: ReturnType<typeof createApp>, body: object = original): request.Test =>
  request(app).post('/api/auth/login').send(body);

describe('Account settings & credentials fault injection', () => {
  test('reports deletion failure for the authenticated account', async () => {
    const { app, auth, stores } = await setup();
    const caller = required(stores.userList[0]);
    const remove = jest.spyOn(stores.users, 'deleteAccount').mockRejectedValueOnce(new Error('write failed'));
    const response = await request(app).delete('/api/users/me').set('Authorization', auth).send({ userId: 'other' });
    expect(response.status).toBe(500);
    expect(remove.mock.calls).toEqual([[caller.id]]);
    expect((await request(app).get('/api/users/me').set('Authorization', auth)).status).toBe(200);
  });

  test.each([
    { outcome: 'bad ID', code: undefined, status: 401 },
    { outcome: 'duplicate', code: 11000, status: 409 },
    { outcome: 'unavailable', code: 42, status: 500 },
  ])('handles MongoDB update failure: $outcome', async ({ code, status }) => {
    const { stores, auth } = await setup();
    const persisted = required(stores.userList[0]);
    const id = code === undefined ? persisted.id : '000000000000000000000001';
    const app = createApp({ sessions: stores.sessions, users: { ...mongoUserStore, findById: () => Promise.resolve({ ...persisted, id }) } });
    if (code !== undefined) {
      const query = UserModel.findByIdAndUpdate();
      jest.spyOn(query, 'exec').mockRejectedValueOnce(Object.assign(new Error('write failed'), { code }));
      jest.spyOn(UserModel, 'findByIdAndUpdate').mockReturnValueOnce(query);
    }
    try {
      const response = await patch(app, auth, { displayName: 'Changed' });
      expect(response.status).toBe(status);
      expect(response.body).not.toHaveProperty('user');
    } finally { jest.restoreAllMocks(); }
  });

  test('rejects no-op edits, missing accounts, and passwordless reauth', async () => {
    const { stores, app, auth } = await setup();
    expect((await patch(app, auth, { currentPassword: original.password })).status).toBe(400);
    jest.spyOn(stores.users, 'update').mockResolvedValueOnce(null);
    expect((await patch(app, auth, { displayName: 'Updated' })).status).toBe(401);
    delete required(stores.userList[0]).passwordHash;
    expect((await patch(app, auth, { newPassword: 'another password', currentPassword: original.password })).status).toBe(403);
  });

  test.each([{}, { id: 'another-user' }, { displayName: '' }, { email: 'bad' }, { phoneNumber: '123' },
    { phoneNumber: 123456789 }, { phoneNumber: '1234567890123456' }, { phoneNumber: '(123) 45A-6789' },
    { displayName: 'invalid\u007fname' }, { timeZone: 'Asia/Hong_Kong' }, { defaultCurrency: 'USD' },
    { avatarDataUrl: 'https://external.example/photo.jpg' }, { avatarDataUrl: 'data:image/jpeg;base64,YWJj' },
    { avatarDataUrl: 'data:image/jpeg;base64,/9j/' }, { avatarDataUrl: 'data:image/jpeg;base64,ANj/2Q==' },
    { avatarDataUrl: 'data:image/jpeg;base64,/9j/2R==' }, { avatarDataUrl: 'a'.repeat(180001) },
    { newPassword: 'short' }])('rejects invalid updates %#', async changes => {
    const { app, auth, stores } = await setup();
    const before = JSON.stringify(stores.userList);
    expect((await patch(app, auth, changes)).status).toBe(400);
    expect(JSON.stringify(stores.userList)).toBe(before);
  });

  test('bounds avatar payloads and permits clearing a photo', async () => {
    const { app, auth, stores } = await setup();
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(18000), Buffer.from([0xff, 0xd9])]);
    const photo = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    expect((await patch(app, auth, { avatarDataUrl: photo })).status).toBe(200);
    expect(required(stores.userList[0]).avatarDataUrl).toBe(photo);
    expect((await patch(app, auth, { avatarDataUrl: '' })).status).toBe(200);
    expect((await patch(app, auth, { avatarDataUrl: 'x'.repeat(200000) })).status).toBe(413);
  });

  test('handles concurrent duplicate email and failed credential write', async () => {
    const { app, auth, stores } = await setup();
    const otherToken = (await login(app)).body.token as string;
    stores.users.update = () => Promise.reject(new DuplicateAccountError());
    expect((await patch(app, auth, { email: 'unique@example.com', currentPassword: original.password })).status).toBe(409);

    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    stores.users.update = () => Promise.reject(new Error('Database unavailable'));
    try {
      expect((await patch(app, auth, { email: 'changed@example.com', newPassword: 'new passphrase', currentPassword: original.password })).status).toBe(500);
      expect((await request(app).get('/api/users/me').set('Authorization', `Bearer ${otherToken}`)).status).toBe(200);
    } finally { log.mockRestore(); }
  });

  test('Google-only accounts must reconfirm the same Google identity', async () => {
    const previous = process.env.GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_ID = 'test.apps.googleusercontent.com';
    try {
      const stores = memoryStores();
      const user = await stores.users.create({ email: 'google@example.com', displayName: 'Google', googleId: 'google-user' });
      const session = await startSession(stores.sessions, user);
      const verifyToken = jest.fn((token: string) => Promise.resolve({ sub: token, email_verified: true, exp: Date.now() / 1000 + 600,
        iss: 'https://accounts.google.com', aud: 'test.apps.googleusercontent.com', iat: Date.now() / 1000 }));
      const app = createApp({ ...stores, verifyToken });
      const auth = `Bearer ${session.token}`;
      expect((await patch(app, auth, { newPassword: 'new password' })).status).toBe(403);
      expect((await patch(app, auth, { newPassword: 'new password', googleIdToken: 'wrong-user' })).status).toBe(403);
      const response = await patch(app, auth, { newPassword: 'new password', googleIdToken: 'google-user' });
      expect(response.status).toBe(200);
      expect(response.body.user.signInMethods).toEqual(['password', 'google']);
    } finally {
      if (previous === undefined) delete process.env.GOOGLE_CLIENT_ID; else process.env.GOOGLE_CLIENT_ID = previous;
    }
  });
});
