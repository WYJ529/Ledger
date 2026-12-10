import request from 'supertest';
import { Types } from 'mongoose';
import { createApp } from '../../src/app';
import { ExpenseModel, GroupModel } from '../../src/groupStore';
import { SplitSessionModel } from '../../src/splitSessionStore';
import { mongoSessionStore, mongoUserStore, SessionModel, UserModel } from '../../src/userStore';
import { startSession } from '../../src/session';
import { useIsolatedMongo } from '../helpers/isolatedMongo';
import { required, requiredString } from '../helpers/testUtils';

const app = createApp();
let ownerAuth: string;
let memberAuth: string;
let outsiderAuth: string;
let groupId: string;
let ids: string[];

useIsolatedMongo('split-sessions-test', [SplitSessionModel, ExpenseModel, GroupModel, UserModel, SessionModel]);

beforeEach(async () => {
  const accounts = [];
  for (const name of ['owner', 'member', 'third', 'outsider']) {
    const user = await mongoUserStore.create({ email: `${name}@example.com`, displayName: name });
    accounts.push(await startSession(mongoSessionStore, user));
  }
  ids = accounts.slice(0, 3).map(a => a.user.id);
  ownerAuth = `Bearer ${required(accounts[0]).token}`;
  memberAuth = `Bearer ${required(accounts[1]).token}`;
  outsiderAuth = `Bearer ${required(accounts[3]).token}`;
  const group = await GroupModel.create({ name: 'Dinner club', currency: 'CAD', ownerId: required(ids[0]), memberIds: ids });
  groupId = group.id;
});

function startPayload(overrides: Record<string, unknown> = {}) {
  return {
    reviewed: true, requestId: 'split-create-00000001', description: 'Dinner', amountCents: 1800, paidBy: ids[0],
    units: [
      { unitId: 'burger-1', description: 'Burger', amountCents: 1200 },
      { unitId: 'fries-1', description: 'Fries', amountCents: 600 },
    ],
    ...overrides,
  };
}

const createSplit = (body: object = startPayload(), auth = ownerAuth) =>
  request(app).post(`/api/groups/${groupId}/split-sessions`).set('Authorization', auth).send(body);
const snapshot = (auth = ownerAuth) =>
  request(app).get(`/api/groups/${groupId}/snapshot`).set('Authorization', auth);
const claim = (sessionId: string, body: object, auth = memberAuth) =>
  request(app).post(`/api/split-sessions/${sessionId}/claims`).set('Authorization', auth).send(body);
const finalize = (sessionId: string, auth = ownerAuth) =>
  request(app).post(`/api/split-sessions/${sessionId}/finalize`).set('Authorization', auth).send({});

describe('Unmocked: POST /api/groups/:groupId/split-sessions', () => {
  test('owner starts a split session and replays idempotently', async () => {
    const created = await createSplit();
    expect(created.status).toBe(201);
    expect(created.body.session).toMatchObject({ description: 'Dinner', amountCents: 1800, status: 'open', version: 0, sequence: 1 });
    const replay = await createSplit();
    expect(replay.status).toBe(200);
    expect(replay.body.session.id).toBe(created.body.session.id);
    const conflict = await createSplit(startPayload({ description: 'Other dinner' }));
    expect(conflict.status).toBe(409);
  });

  test('blocks non-owner and outsiders', async () => {
    expect((await createSplit(startPayload(), memberAuth)).status).toBe(403);
    expect((await createSplit(startPayload(), outsiderAuth)).status).toBe(404);
  });

  test.each([
    ['unreviewed receipt', { reviewed: false }],
    ['blank description', { description: '   ' }],
    ['non-member payer', { paidBy: new Types.ObjectId().toString() }],
    ['empty units', { units: [] }],
    ['duplicate unit IDs', { units: [{ unitId: 'a', description: 'A', amountCents: 900 }, { unitId: 'a', description: 'B', amountCents: 900 }] }],
    ['blank unit description', { units: [{ unitId: 'a', description: '', amountCents: 1800 }] }],
    ['non-positive unit cents', { units: [{ unitId: 'a', description: 'A', amountCents: 0 }] }],
    ['mismatched total', { amountCents: 2000 }],
    ['negative tax', { taxCents: -1 }],
    ['invalid requestId', { requestId: 'short' }],
  ])('rejects %s with 400', async (_label, overrides) => {
    expect((await createSplit(startPayload(overrides))).status).toBe(400);
    expect(await SplitSessionModel.countDocuments()).toBe(0);
  });
});

describe('Unmocked: GET /api/groups/:groupId/snapshot', () => {
  test('returns expenses and split sessions for members only', async () => {
    await createSplit();
    const res = await snapshot(memberAuth);
    expect(res.status).toBe(200);
    expect(res.body.splitSessions).toHaveLength(1);
    expect((await snapshot(outsiderAuth)).status).toBe(404);
  });
});

describe('Unmocked: POST /api/split-sessions/:sessionId/claims', () => {
  test('claims atomically, rejects competing claims, and allows owner release', async () => {
    const id = requiredString((await createSplit()).body.session.id);
    const first = await claim(id, { unitId: 'burger-1', action: 'claim' }, memberAuth);
    expect(first.status).toBe(200);
    expect(first.body.session.version).toBe(1);
    expect(first.body.session.units[0].ownerId).toBe(ids[1]);

    // Competing claim fails with 409 and returns authoritative session
    const race = await claim(id, { unitId: 'burger-1', action: 'claim' }, ownerAuth);
    expect(race.status).toBe(409);
    expect(race.body.session.units[0].ownerId).toBe(ids[1]);

    // Non-claimant cannot release
    expect((await claim(id, { unitId: 'burger-1', action: 'unclaim' }, ownerAuth)).status).toBe(403);

    // Claimant can release and re-releasing is idempotent
    const released = await claim(id, { unitId: 'burger-1', action: 'unclaim' }, memberAuth);
    expect(released.status).toBe(200);
    expect(released.body.session.units[0].ownerId).toBeNull();
    const releasedAgain = await claim(id, { unitId: 'burger-1', action: 'unclaim' }, memberAuth);
    expect(releasedAgain.status).toBe(200);
  });

  test('validates session ID, unit ID, action, and membership', async () => {
    const id = requiredString((await createSplit()).body.session.id);
    expect((await claim('not-an-id', { unitId: 'burger-1', action: 'claim' })).status).toBe(404);
    expect((await claim(new Types.ObjectId().toString(), { unitId: 'burger-1', action: 'claim' })).status).toBe(404);
    expect((await claim(id, { unitId: 'burger-1', action: 'claim' }, outsiderAuth)).status).toBe(404);
    expect((await claim(id, { unitId: 'missing', action: 'claim' })).status).toBe(404);
    expect((await claim(id, { unitId: 'burger-1', action: 'steal' })).status).toBe(400);
  });
});

describe('Unmocked: POST /api/split-sessions/:sessionId/finalize', () => {
  test('posts one group expense with proportional tax and tip and blocks later claims/refinalization', async () => {
    const created = await createSplit(startPayload({ amountCents: 2070, taxCents: 90, tipCents: 180 }));
    const id = requiredString(created.body.session.id);

    // Unclaimed items block finalization
    expect((await finalize(id)).status).toBe(400);

    await claim(id, { unitId: 'burger-1', action: 'claim' }, ownerAuth);
    await claim(id, { unitId: 'fries-1', action: 'claim' }, memberAuth);

    // Only owner can finalize
    expect((await finalize(id, memberAuth)).status).toBe(403);
    expect((await finalize(id, outsiderAuth)).status).toBe(404);

    const finalized = await finalize(id, ownerAuth);
    expect(finalized.status).toBe(200);
    expect(finalized.body.session.status).toBe('finalized');
    expect(finalized.body.expense.shares).toEqual([
      { userId: ids[0], amountCents: 1380 },
      { userId: ids[1], amountCents: 690 },
    ]);

    // Later claims and re-finalization return 409
    expect((await claim(id, { unitId: 'burger-1', action: 'unclaim' }, ownerAuth)).status).toBe(409);
    expect((await finalize(id, ownerAuth)).status).toBe(409);
  });

  test('rejects corrupted totals that do not reconcile', async () => {
    const id = requiredString((await createSplit()).body.session.id);
    await claim(id, { unitId: 'burger-1', action: 'claim' }, ownerAuth);
    await claim(id, { unitId: 'fries-1', action: 'claim' }, memberAuth);
    await SplitSessionModel.updateOne({ _id: id }, { $set: { amountCents: 9999 } });
    expect((await finalize(id)).status).toBe(400);
  });
});
