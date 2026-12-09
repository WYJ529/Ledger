import { operatorShapedIds, required, requiredString } from '../helpers/testUtils';
import request from 'supertest';
import { Types } from 'mongoose';
import { useIsolatedMongo } from '../helpers/isolatedMongo';
import { createApp } from '../../src/app';
import { GroupModel, GroupInvitationModel, ExpenseModel } from '../../src/groupStore';
import { hashToken, startSession } from '../../src/session';
import { mongoUserStore, mongoSessionStore, UserModel, SessionModel } from '../../src/userStore';

const app = createApp();
let accounts: { id: string; auth: string }[];
const originalBase = process.env.PUBLIC_APP_URL;
const originalFingerprints = process.env.ANDROID_SHA256_FINGERPRINTS;
useIsolatedMongo('group-management-test', [GroupInvitationModel, ExpenseModel, GroupModel, SessionModel, UserModel]);
beforeEach(async () => {
  delete process.env.PUBLIC_APP_URL;
  delete process.env.ANDROID_SHA256_FINGERPRINTS;
  accounts = [];
  for (const displayName of ['Joy', 'Alex', 'Sam']) {
    const user = await mongoUserStore.create({ displayName, email: `${displayName.toLowerCase()}@example.com` });
    const session = await startSession(mongoSessionStore, user);
    accounts.push({ id: user.id, auth: `Bearer ${session.token}` });
  }
});
afterAll(() => {
  if (originalBase === undefined) delete process.env.PUBLIC_APP_URL; else process.env.PUBLIC_APP_URL = originalBase;
  if (originalFingerprints === undefined) delete process.env.ANDROID_SHA256_FINGERPRINTS; else process.env.ANDROID_SHA256_FINGERPRINTS = originalFingerprints;
});

function create(overrides: Record<string, unknown> = {}): request.Test {
  return request(app).post('/api/groups').set('Authorization', required(accounts[0]).auth).send({
    name: 'Roommates', description: 'Shared groceries', currency: 'CAD', requestId: 'group-submission-0001', ...overrides });
}
function get(path: string, account = 0): request.Test { return request(app).get(path).set('Authorization', required(accounts.at(account)).auth); }
function post(path: string, account = 0): request.Test { return request(app).post(path).set('Authorization', required(accounts.at(account)).auth); }
function rename(id: string, name: string, account = 0, extra: object = {}): request.Test {
  return request(app).put(`/api/groups/${id}/name`).set('Authorization', required(accounts.at(account)).auth).send({ name, ...extra });
}
function remove(id: string, account = 0): request.Test { return request(app).delete(`/api/groups/${id}`).set('Authorization', required(accounts.at(account)).auth); }
function tokenOf(res: request.Response): string { return required(requiredString(res.body.invitation.deepLink).split('/').pop()); }
function accept(token: string, account = 1): request.Test { return post(`/api/groups/invitations/${token}/accept`, account); }
// Owner creates a group; account 1 joins it.
async function joinedGroup() {
  const created = await create();
  await accept(tokenOf(created));
  return { id: created.body.group.id as string, token: tokenOf(created) };
}

describe('POST /api/groups', () => {

  test('normalizes optional fields on creation and replay', async () => {
    expect((await create({ name: null })).status).toBe(400);
    const optional = { description: undefined, currency: undefined };
    const created = await create(optional);
    expect(created.status).toBe(201);
    await GroupModel.updateOne({ _id: created.body.group.id }, { description: null });
    const replay = await create(optional);
    expect(replay.status).toBe(200);
    expect(replay.body.group).toMatchObject({ id: created.body.group.id, description: '', currency: 'CAD' });
    const invalidRename = await request(app).put(`/api/groups/${created.body.group.id}/name`)
      .set('Authorization', required(accounts[0]).auth).send({});
    expect(invalidRename.status).toBe(400);
  });

  test('Creates the authenticated owner and stores only the invitation hash', async () => {
    const res = await create({ ownerId: required(accounts[1]).id, memberIds: [required(accounts[1]).id] });
    expect(res.status).toBe(201);
    expect(res.body.group).toMatchObject({ name: 'Roommates', ownerId: required(accounts[0]).id, memberCount: 1 });
    const group = await GroupModel.findById(res.body.group.id).lean();
    expect(required(group).memberIds.map(String)).toEqual([required(accounts[0]).id]);
    const token = tokenOf(res);
    const stored = await GroupInvitationModel.findOne().lean();
    expect(required(stored).tokenHash).toBe(hashToken(token));
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(Date.parse(requiredString(res.body.invitation.expiresAt)) - Date.now()).toBeGreaterThan(6.9 * 86400000);
  });

  test('Concurrent retries return one group and reject conflicting reuse', async () => {
    const results = await Promise.all([create(), create()]);
    expect(results.map(({ status }: { status: number }) => status).sort()).toEqual([200, 201]);
    expect(required(results[0]).body.group.id).toBe(required(results[1]).body.group.id);
    expect(await GroupModel.countDocuments()).toBe(1);
    expect((await create({ name: 'Different' })).status).toBe(409);
  });

  test('Validates creation without writing a group', async () => {
    for (const body of [{ name: ' ' }, { name: 'a'.repeat(61) }, { description: 'a'.repeat(241) },
      { currency: 'XXX' }, { requestId: '' }]) expect((await create(body)).status).toBe(400);
    expect(await GroupModel.countDocuments()).toBe(0);
  });

  test.each(operatorShapedIds('group-submission-0001'))('Rejects invalid submission ID $requestId', async ({ requestId }) => {
    await create({ requestId }).expect(400);
    expect(await GroupModel.countDocuments()).toBe(0);
  });

  test('Creates groups in each added currency', async () => {
    for (const [index, currency] of ['AUD', 'HKD', 'SGD', 'KRW', 'MXN', 'INR'].entries()) {
      const res = await create({ name: `Trip ${currency}`, currency, requestId: `currency-group-000${index}` });
      expect(res.status).toBe(201);
      expect(res.body.group.currency).toBe(currency);
    }
    expect(await GroupModel.countDocuments()).toBe(6);
  });

  test('Rejects invalid deployment configuration before creation', async () => {
    process.env.PUBLIC_APP_URL = 'https://ledger.example/unsupported-path';
    expect((await create()).status).toBe(503);
    expect(await GroupModel.countDocuments()).toBe(0);
  });
});

describe('Unmocked: GET /api/groups/invitations/:token', () => {

  test('hides invitations from a deleted inviter', async () => {
    const token = tokenOf(await create());
    await UserModel.deleteOne({ _id: required(accounts[0]).id });
    const response = await get(`/api/groups/invitations/${token}`, 1);
    expect(response.status).toBe(404);
    expect(response.body).not.toHaveProperty('group');
  });

  test('Previews an invitation without joining', async () => {
    const created = await create(); const token = tokenOf(created); const id = created.body.group.id;
    const preview = await get(`/api/groups/invitations/${token}`, 1);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ inviterName: 'Joy', alreadyMember: false, group: { name: 'Roommates' } });
    expect((await get('/api/groups', 1)).body.groups).toEqual([]);
    expect((await get(`/api/groups/${id}/summary`, 1)).status).toBe(404);
  });

  test('Reports existing membership', async () => {
    const { token } = await joinedGroup();
    expect((await get(`/api/groups/invitations/${token}`, 1)).body.alreadyMember).toBe(true);
  });

  test('Hides expired and malformed invitations', async () => {
    const created = await create(); const token = tokenOf(created);
    await GroupInvitationModel.updateOne({ tokenHash: hashToken(token) }, { expiresAt: new Date(Date.now() - 1000) });
    for (const invalid of [token, 'invalid', 'b'.repeat(43)]) {
      expect((await get(`/api/groups/invitations/${invalid}`, 1)).status).toBe(404);
    }
  });
});

describe('POST /api/groups/invitations/:token/accept', () => {
  test('Joins as a member exactly once', async () => {
    const created = await create(); const token = tokenOf(created); const id = created.body.group.id;
    const results = await Promise.all([accept(token), accept(token)]);
    expect(results.map(({ status }: { status: number }) => status)).toEqual([200, 200]);
    const summary = await get(`/api/groups/${id}/summary`, 1);
    expect(summary.body.group.members).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: required(accounts[0]).id, role: 'owner' }),
      expect.objectContaining({ id: required(accounts[1]).id, role: 'member' }),
    ]));
    expect(summary.body.group.members).toHaveLength(2);
  });

  test('Does not add members through expired or malformed invitations', async () => {
    const created = await create(); const token = tokenOf(created);
    await GroupInvitationModel.updateOne({ tokenHash: hashToken(token) }, { expiresAt: new Date(Date.now() - 1000) });
    for (const invalid of [token, 'invalid', 'b'.repeat(43)]) expect((await accept(invalid)).status).toBe(404);
    expect(required(await GroupModel.findById(created.body.group.id)).memberIds).toHaveLength(1);
  });

  test('Enforces the member limit atomically', async () => {
    const created = await create(); const token = tokenOf(created);
    await GroupModel.updateOne({ _id: created.body.group.id }, { memberIds: [required(accounts[0]).id, ...Array.from({ length: 98 }, () => new Types.ObjectId())] });
    const results = await Promise.all([accept(token, 1), accept(token, 2)]);
    expect(results.map(({ status }: { status: number }) => status).sort()).toEqual([200, 409]);
    expect((await accept(token, 0)).status).toBe(200);
    expect(required(await GroupModel.findById(created.body.group.id)).memberIds).toHaveLength(100);
  });
});

describe('Unmocked: POST /api/groups/:groupId/invitations', () => {

  test('rejects an insecure production invitation origin', async () => {
    const group = await create();
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    process.env.PUBLIC_APP_URL = 'http://ledger.example';
    try {
      const response = await post(`/api/groups/${group.body.group.id}/invitations`);
      expect(response.status).toBe(503);
      expect(response.body.error).toContain('HTTPS');
      expect(await GroupInvitationModel.countDocuments()).toBe(1);
    } finally { process.env.NODE_ENV = originalEnv; }
  });

  test('Lets any member invite and hides the group from nonmembers', async () => {
    const { id } = await joinedGroup();
    const invite = await post(`/api/groups/${id}/invitations`, 1);
    expect(invite.status).toBe(201);
    expect((await get(`/api/groups/invitations/${tokenOf(invite)}`, 2)).body.inviterName).toBe('Alex');
    expect((await post(`/api/groups/${id}/invitations`, 2)).status).toBe(404);
  });
});

describe('PUT /api/groups/:groupId/name', () => {
  test('Lets a member rename without changing anything else', async () => {
    const { id } = await joinedGroup();
    const renamed = await rename(id, ' New name ', 1, { ownerId: required(accounts[1]).id, currency: 'USD', memberIds: [] });
    expect(renamed.status).toBe(200);
    expect(renamed.body.group).toMatchObject({ name: 'New name', ownerId: required(accounts[0]).id, currency: 'CAD', memberCount: 2 });
  });

  test('Rejects nonmembers and blank names', async () => {
    const { id } = await joinedGroup();
    expect((await rename(id, 'Stolen', 2)).status).toBe(404);
    expect((await rename(id, ' ', 1)).status).toBe(400);
    expect((await GroupModel.findById(id))?.name).toBe('Roommates');
  });
});

describe('DELETE /api/groups/:groupId', () => {
  test('Hides the group from everyone and invalidates its invitations', async () => {
    const { id, token } = await joinedGroup();
    expect((await post(`/api/groups/${id}/expenses`).send({ description: 'Milk', amount: '3.00', paidBy: required(accounts[0]).id,
      splitMode: 'equal', shares: [{ userId: required(accounts[0]).id }], requestId: 'bill-submission-0001' })).status).toBe(201);
    expect((await remove(id)).status).toBe(204);
    for (const account of [0, 1]) {
      expect((await get('/api/groups', account)).body.groups).toEqual([]);
      expect((await get(`/api/groups/${id}/summary`, account)).status).toBe(404);
    }
    expect((await accept(token, 2)).status).toBe(404);
    expect((await get(`/api/groups/invitations/${token}`, 2)).status).toBe(404);
    expect((await request(app).get(`/invite/${token}`)).status).toBe(404);
    expect(await ExpenseModel.countDocuments({ groupId: id })).toBe(1);
    expect(required(await GroupModel.findById(id)).deletedAt).toBeTruthy();
  });

  test('Only the owner can delete', async () => {
    const { id } = await joinedGroup();
    expect((await remove(id, 1)).status).toBe(403);
    expect(required(await GroupModel.findById(id)).deletedAt).toBeFalsy();
  });
});

describe('Unmocked: GET /invite/:token', () => {
  test('Escapes group text and provides the app link without joining', async () => {
    process.env.PUBLIC_APP_URL = 'https://ledger.example';
    const created = await create({ name: '<script>alert(1)</script>' }); const token = tokenOf(created);
    expect(created.body.invitation.link).toBe(`https://ledger.example/invite/${token}`);
    const page = await request(app).get(`/invite/${token}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('&lt;script&gt;');
    expect(page.text).not.toContain('<script>');
    expect(page.text).toContain(`ledger://invite/${token}`);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(required(await GroupModel.findById(created.body.group.id)).memberIds).toHaveLength(1);
  });

  test('Never turns a malicious token into HTML', async () => {
    const token = encodeURIComponent('"><img src=x onerror=alert(1)>');
    const page = await request(app).get(`/invite/${token}`);
    expect(page.status).toBe(404);
    expect(page.text).not.toContain('<img');
    expect(page.text).not.toContain('href=');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
  });
});

describe('Unmocked: GET /.well-known/assetlinks.json', () => {
  test('Serves the configured app association', async () => {
    expect((await request(app).get('/.well-known/assetlinks.json')).status).toBe(503);
    process.env.ANDROID_SHA256_FINGERPRINTS = Array(32).fill('AB').join(':');
    const association = await request(app).get('/.well-known/assetlinks.json');
    expect(association.status).toBe(200);
    expect(association.body[0].target.package_name).toBe('com.example.cpen321application');
  });
});
