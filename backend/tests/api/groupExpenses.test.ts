import { operatorShapedIds, required, requiredString } from '../helpers/testUtils';
import request from 'supertest';
import { createApp } from '../../src/app';
import { ExpenseModel, GroupModel, groupMembershipEvents } from '../../src/groupStore';
import { mongoUserStore, mongoSessionStore, SessionModel, UserModel } from '../../src/userStore';
import { useIsolatedMongo } from '../helpers/isolatedMongo';
import { startSession } from '../../src/session';
import { MAX_AMOUNT_MINOR } from '../../src/money';

const app = createApp();
let auth: string;
let memberAuth: string;
let outsiderAuth: string;
let groupId: string;
let ids: string[];

useIsolatedMongo('group-expenses-test', [ExpenseModel, GroupModel, UserModel, SessionModel]);
beforeEach(async () => {
  const accounts = [];
  for (const name of ['owner', 'member', 'third', 'outsider']) {
    const user = await mongoUserStore.create({ email: `${name}@example.com`, displayName: name });
    accounts.push(await startSession(mongoSessionStore, user));
  }
  ids = accounts.slice(0, 3).map(account => account.user.id);
  auth = `Bearer ${required(accounts[0]).token}`;
  memberAuth = `Bearer ${required(accounts[1]).token}`;
  outsiderAuth = `Bearer ${required(accounts[3]).token}`;
  const group = await GroupModel.create({ name: 'Roommates', currency: 'CAD', ownerId: required(ids[0]), memberIds: ids });
  groupId = group.id;
});

function bill(overrides: Record<string, unknown> = {}) {
  return { description: 'Dinner', amount: '10.00', paidBy: ids[0], splitMode: 'equal',
    shares: ids.map(userId => ({ userId })), requestId: 'submission-00000001', ...overrides };
}
function post(body: object, token = auth): request.Test {
  return request(app).post(`/api/groups/${groupId}/expenses`).set('Authorization', token).send(body);
}
function put(expenseId: unknown, body: object, token = auth, targetGroupId: unknown = groupId): request.Test {
  return request(app).put(`/api/groups/${requiredString(targetGroupId)}/expenses/${requiredString(expenseId)}`).set('Authorization', token).send(body);
}
function summary(token = auth): request.Test {
  return request(createApp()).get(`/api/groups/${groupId}/summary`).set('Authorization', token);
}
function percentageBill(overrides: Record<string, unknown> = {}) {
  return bill({ splitMode: 'percentage', shares: [
    { userId: ids[0], percentage: '33.33' }, { userId: ids[1], percentage: '33.33' }, { userId: ids[2], percentage: '33.34' },
  ], ...overrides });
}
function adjustedBill(overrides: Record<string, unknown> = {}) {
  return bill({ amount: '40.00', splitMode: 'adjusted', shares: [
    { userId: ids[0] }, { userId: ids[1], adjustment: '8.00' }, { userId: ids[2], adjustment: '-2.00' },
  ], ...overrides });
}
// A custom meal bill: CAD 20 and 30 before tax, individual tips of 15% and 10%.
function mealBill() {
  const calculation = { members: [
    { userId: ids[0], subtotal: '20.00', tipRate: '15' }, { userId: ids[1], subtotal: '30.00', tipRate: '10' },
  ] };
  const payload = bill({ splitMode: 'custom', amount: '58.50', subtotal: '50.00', tax: '2.50', tip: '6.00', customCalculation: calculation,
    shares: [{ userId: ids[0], amount: '24.00' }, { userId: ids[1], amount: '34.50' }] });
  return { calculation, payload };
}

describe('GET /api/groups', () => {
  test('Lists only the groups the caller belongs to', async () => {
    const mine = await request(app).get('/api/groups').set('Authorization', memberAuth);
    expect(mine.status).toBe(200);
    expect(mine.body.groups).toEqual([expect.objectContaining({ id: groupId, name: 'Roommates', memberCount: 3 })]);
    expect((await request(app).get('/api/groups').set('Authorization', outsiderAuth)).body.groups).toEqual([]);
  });
});

describe('Unmocked: GET /api/groups/:groupId/summary', () => {

  test('keeps historical shares when an account has been removed', async () => {
    const created = await post(bill());
    await UserModel.deleteOne({ _id: ids[1] });
    await ExpenseModel.updateOne({ _id: created.body.expense.id }, { $unset: { importedBy: '' } });
    const response = await summary();
    expect(response.status).toBe(200);
    expect(response.body.group.members).toContainEqual({ id: ids[1], displayName: 'Former member', role: 'member' });
    expect(response.body.expenses[0].importedByMe).toBe(false);
  });

  test('Returns an empty summary for an unused group', async () => {
    const res = await request(app).get(`/api/groups/${groupId}/summary`).set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ totalCents: 0, expenseCount: 0, expenses: [], memberShares: [] });
  });

  test('Aggregates persisted bills and member shares', async () => {
    expect((await post(bill())).status).toBe(201);
    expect((await post(bill({ amount: '5.00', splitMode: 'custom', requestId: 'submission-00000002', shares: [
      { userId: ids[0], amount: '1.25' }, { userId: ids[1], amount: '3.75' },
    ] }), memberAuth)).status).toBe(201);
    const res = await summary(memberAuth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ totalCents: 1500, expenseCount: 2, group: { name: 'Roommates', currency: 'CAD' } });
    expect(res.body.memberShares.reduce((sum: number, share: { amountCents: number }) => sum + share.amountCents, 0)).toBe(1500);
    expect(res.body.memberShares.find((s: { userId: string }) => s.userId === ids[1]).amountCents).toBe(708);
    expect(res.body.expenses).toHaveLength(2);
  });

  test('Totals include expenses beyond the recent 50 shown in the UI', async () => {
    await ExpenseModel.insertMany(Array.from({ length: 51 }, (_, i) => ({
      groupId, description: `Bill ${i}`, amountCents: 100, currency: 'CAD', paidBy: ids[0], createdBy: ids[0],
      splitMode: 'equal', shares: [{ userId: ids[0], amountCents: 100 }], requestId: `bulk-submission-${i}`,
    })));
    const res = await request(app).get(`/api/groups/${groupId}/summary`).set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.expenseCount).toBe(51);
    expect(res.body.totalCents).toBe(5100);
    expect(res.body.expenses).toHaveLength(50);
  });

  test('Hides the group from nonmembers and invalid identifiers', async () => {
    expect((await request(app).get(`/api/groups/${groupId}/summary`).set('Authorization', outsiderAuth)).status).toBe(404);
    expect((await request(app).get('/api/groups/invalid/summary').set('Authorization', auth)).status).toBe(404);
    const operator = encodeURIComponent('{"$ne":null}');
    expect((await request(app).get(`/api/groups/${operator}/summary`).set('Authorization', auth)).status).toBe(404);
  });
});

describe('Unmocked: POST /api/groups/:groupId/expenses', () => {

  test('requires a body to create an expense', async () => {
    const response = await request(app).post(`/api/groups/${groupId}/expenses`).set('Authorization', auth);
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('description');
    expect(await ExpenseModel.countDocuments()).toBe(0);
  });

  test('rejects invalid share and meal calculations', async () => {
    for (const [change, error] of [
      [{ description: null }, 'description'], [{ splitMode: 'other' }, 'splitting'],
      [{ shares: [null] }, 'member ID'], [{ shares: [{ userId: 4 }] }, 'member ID'],
      ...[42, 'plus'].map(adjustment => [{ splitMode: 'adjusted', shares: [{ userId: ids[0], adjustment }] }, 'valid adjustment']),
      [{ splitMode: 'adjusted', shares: [{ userId: ids[0], adjustment: '11' }] }, 'larger than'],
      ...[[], undefined, Array(101).fill({})].map(members => [{ customCalculation: { members } }, '1 and 100']),
      ...[[null], [{ userId: 'other' }], [0, 0].map(() => ({ userId: ids[0], subtotal: '1', tipRate: '0' }))].map(
        members => [{ customCalculation: { members } }, 'unique group members']),
      [{ customCalculation: { members: [{ userId: ids[0], subtotal: '0', tipRate: '0' }] } }, 'Meal total'],
    ] as [Record<string, unknown>, string][]) {
      const response = await post(bill(change));
      expect(response.status).toBe(400);
      expect(response.body.error).toContain(error);
    }
    expect(await ExpenseModel.countDocuments()).toBe(0);
  });

  test('replays older expense records with omitted extras', async () => {
    const payload = bill({ splitMode: 'adjusted', shares: ids.map(userId => ({ userId, adjustment: '  ' })) });
    const created = await post(payload);
    expect(created.status).toBe(201);
    await ExpenseModel.updateOne({ _id: created.body.expense.id }, { $unset: { subtotalCents: '', taxCents: '', tipCents: '' } });
    const replay = await post(payload);
    expect(replay.status).toBe(200);
    expect(replay.body.expense.id).toBe(created.body.expense.id);
    expect(await ExpenseModel.countDocuments()).toBe(1);
  });

  test.each(['CAD', 'JPY'])('Persists the monetary ceiling and rejects the next minor unit for %s', async currency => {
    await GroupModel.updateOne({ _id: groupId }, { currency });
    const amount = currency === 'JPY' ? '1000000000000' : '10000000000.00';
    const tooLarge = currency === 'JPY' ? '1000000000001' : '10000000000.01';
    const saved = await post(bill({ amount: '  ' + amount + '\n', splitMode: 'percentage',
      shares: [{ userId: ids[0], percentage: ' 33.33 ' }, { userId: ids[1], percentage: '66.67' }] }));
    expect(saved.status).toBe(201);
    expect(saved.body.expense).toMatchObject({ amountCents: MAX_AMOUNT_MINOR, currency });
    expect(saved.body.expense.shares.map((share: { amountCents: number }) => share.amountCents)).toEqual([333300000000, 666700000000]);
    expect((await ExpenseModel.findById(requiredString(saved.body.expense.id)))?.amountCents).toBe(MAX_AMOUNT_MINOR);
    expect((await post(bill({ amount: tooLarge, requestId: 'submission-too-large' }))).status).toBe(400);
    expect((await summary()).body.totalCents).toBe(MAX_AMOUNT_MINOR);
    expect(await ExpenseModel.countDocuments()).toBe(1);
  });

  test('Lets members add equal and custom bills', async () => {
    const first = await post(bill());
    expect(first.status).toBe(201);
    expect(first.body.expense.shares.map((s: { amountCents: number }) => s.amountCents)).toEqual([334, 333, 333]);
    const second = await post(bill({ amount: '5.00', splitMode: 'custom', requestId: 'submission-00000002', shares: [
      { userId: ids[0], amount: '1.25' }, { userId: ids[1], amount: '3.75' },
    ] }), memberAuth);
    expect(second.status).toBe(201);
    expect(await ExpenseModel.countDocuments({ groupId })).toBe(2);
  });

  test('Persists the tax and tip breakdown and protects retries', async () => {
    const input = bill({ subtotal: '10.00', tax: '1.23', tip: '1.50', amount: '12.73' });
    const saved = await post(input);
    expect(saved.status).toBe(201);
    expect(saved.body.expense).toMatchObject({ subtotalCents: 1000, taxCents: 123, tipCents: 150, amountCents: 1273 });
    expect(saved.body.expense.shares.map((s: { amountCents: number }) => s.amountCents)).toEqual([425, 424, 424]);
    expect((await post(input)).status).toBe(200);
    expect((await post({ ...input, tax: '1.22', tip: '1.51' })).status).toBe(409);
  });

  test('Rejects inconsistent or invalid tax and tip totals', async () => {
    for (const fields of [
      { subtotal: '9.00' }, { subtotal: '10', tax: '-1' }, { subtotal: '10', tip: '0.001' },
      { subtotal: '10000000000.00', tax: '0.01', amount: '10000000000.01' },
    ]) expect((await post(bill(fields))).status).toBe(400);
    expect(await ExpenseModel.countDocuments()).toBe(0);
  });

  test('Persists a meal calculation and rejects tampering', async () => {
    const { calculation, payload } = mealBill();
    expect((await post(payload)).status).toBe(201);
    const res = await summary(memberAuth);
    expect(res.body.expenses[0].customCalculation.members.map((m: { tipRate: string }) => m.tipRate).sort()).toEqual(['10.00', '15.00']);
    expect(res.body.expenses[0].customCalculation.members).toHaveLength(2);
    expect((await post(payload)).status).toBe(200);
    const members = calculation.members.map(m => ({ ...m, tipRate: '0' }));
    expect((await post({ ...payload, customCalculation: { ...calculation, members } })).status).toBe(400);
    expect((await post({ ...payload, customCalculation: { members: members.map(m => ({ ...m, tipRate: '101' })) } })).status).toBe(400);
  });

  test('Rejects invalid bills without saving', async () => {
    for (const overrides of [
      { amount: '0' }, { amount: '1.001' }, { amount: 10 }, { description: ' ' },
      { shares: [] }, { shares: [{ userId: ids[0] }, { userId: ids[0] }] },
      { shares: [{ userId: 'outsider' }] }, { paidBy: 'outsider' }, { requestId: '' },
      { splitMode: 'custom', shares: [{ userId: ids[0], amount: '9.99' }] },
    ]) expect((await post(bill(overrides))).status).toBe(400);
    expect(await ExpenseModel.countDocuments()).toBe(0);
  });

  test.each(operatorShapedIds('submission-00000001'))('Rejects invalid submission ID $requestId', async ({ requestId }) => {
    await post(bill({ requestId })).expect(400);
    expect(await ExpenseModel.countDocuments()).toBe(0);
  });

  test('Concurrent retries save a single expense', async () => {
    const results = await Promise.all([post(bill()), post(bill())]);
    expect(results.map(({ status }: { status: number }) => status).sort()).toEqual([200, 201]);
    expect(required(results[0]).body.expense.id).toBe(required(results[1]).body.expense.id);
    expect(await ExpenseModel.countDocuments()).toBe(1);
    expect((await post(bill({ description: 'Changed' }))).status).toBe(409);
  });

  test('Reserves the split-session request ID prefix', async () => {
    const response = await post(bill({ requestId: 'split-session-000000000000000000000001' }));
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/reserved for finalized split sessions/);
    expect(await ExpenseModel.countDocuments({ groupId })).toBe(0);
  });

  test('Rejects nonmembers and revoked sessions', async () => {
    expect((await post(bill(), outsiderAuth)).status).toBe(404);
    await request(app).post('/api/auth/logout').set('Authorization', memberAuth);
    expect((await post(bill(), memberAuth)).status).toBe(401);
    expect(await ExpenseModel.countDocuments()).toBe(0);
  });

  test('Calculates percentages independently of caller-supplied amounts', async () => {
    const shares = [
      { userId: ids[0], percentage: '33.33', amount: '999' },
      { userId: ids[1], percentage: '33.33', percentageBasisPoints: 10000 },
      { userId: ids[2], percentage: '33.34', amountCents: 0 },
    ];
    const response = await post(percentageBill({ shares }));
    expect(response.status).toBe(201);
    expect(response.body.expense).toMatchObject({ splitMode: 'percentage', amountCents: 1000 });
    expect(response.body.expense.shares).toEqual([
      { userId: ids[0], percentageBasisPoints: 3333, amountCents: 333 },
      { userId: ids[1], percentageBasisPoints: 3333, amountCents: 333 },
      { userId: ids[2], percentageBasisPoints: 3334, amountCents: 334 },
    ]);
    const res = await summary(memberAuth);
    expect(res.body).toMatchObject({ totalCents: 1000, expenseCount: 1 });
    expect(res.body.expenses[0].shares).toEqual(response.body.expense.shares);
    const saved = await ExpenseModel.findById(requiredString(response.body.expense.id));
    expect(saved?.shares.map(share => share.percentageBasisPoints)).toEqual([3333, 3333, 3334]);
  });

  test('Replays identical percentages even when member order changes', async () => {
    const input = percentageBill();
    const first = await post(input);
    const retry = await post({ ...input, shares: [...input.shares].reverse() });
    expect(first.status).toBe(201);
    expect(retry.status).toBe(200);
    expect(retry.body.expense.id).toBe(first.body.expense.id);
    expect(await ExpenseModel.countDocuments()).toBe(1);
  });

  test('Rejects changed percentages even when they round to the same cents', async () => {
    const first = await post(percentageBill({ amount: '0.01', shares: [
      { userId: ids[0], percentage: '50' }, { userId: ids[1], percentage: '50' },
    ] }));
    expect(first.status).toBe(201);
    const retry = await post(percentageBill({ amount: '0.01', shares: [
      { userId: ids[0], percentage: '60' }, { userId: ids[1], percentage: '40' },
    ] }));
    expect(retry.status).toBe(409);
    expect((await ExpenseModel.findById(requiredString(first.body.expense.id)))?.shares.map(share => share.percentageBasisPoints)).toEqual([5000, 5000]);
    expect(await ExpenseModel.countDocuments()).toBe(1);
  });

  test.each(['99.99', '100.01', '-1', '1.001', '', 100, null])('Rejects invalid single-participant percentage %s', async percentage => {
    const response = await post(percentageBill({ shares: [{ userId: ids[0], percentage }] }));
    expect(response.status).toBe(400);
    expect(await ExpenseModel.countDocuments()).toBe(0);
  });

  test('Retains a zero-percent participant on a tiny bill', async () => {
    const response = await post(percentageBill({ amount: '0.01', shares: [
      { userId: ids[0], percentage: '0' }, { userId: ids[1], percentage: '100' },
    ] }));
    expect(response.status).toBe(201);
    expect(response.body.expense.shares).toEqual([
      { userId: ids[0], percentageBasisPoints: 0, amountCents: 0 },
      { userId: ids[1], percentageBasisPoints: 10000, amountCents: 1 },
    ]);
  });

  test('Calculates shares from adjustments', async () => {
    const shares = [
      { userId: ids[0], amount: '999' }, { userId: ids[1], adjustment: '8.00', amountCents: 0 }, { userId: ids[2], adjustment: '-2.00' },
    ];
    const response = await post(adjustedBill({ shares }));
    expect(response.status).toBe(201);
    expect(response.body.expense).toMatchObject({ splitMode: 'adjusted', amountCents: 4000 });
    expect(response.body.expense.shares).toEqual([
      { userId: ids[0], adjustmentCents: 0, amountCents: 1134 },
      { userId: ids[1], adjustmentCents: 800, amountCents: 1933 },
      { userId: ids[2], adjustmentCents: -200, amountCents: 933 },
    ]);
    const res = await summary(memberAuth);
    expect(res.body).toMatchObject({ totalCents: 4000, expenseCount: 1 });
    expect(res.body.expenses[0].shares).toEqual(response.body.expense.shares);
    expect((await ExpenseModel.findById(requiredString(response.body.expense.id)))?.shares.map(share => share.adjustmentCents)).toEqual([0, 800, -200]);
  });

  test('Replays identical adjustments and rejects changed ones', async () => {
    const input = adjustedBill();
    const first = await post(input);
    const retry = await post({ ...input, shares: [...input.shares].reverse() });
    expect(retry.status).toBe(200);
    expect(retry.body.expense.id).toBe(first.body.expense.id);
    const changed = await post(adjustedBill({ shares: [{ userId: ids[0] }, { userId: ids[1], adjustment: '9.00' }, { userId: ids[2] }] }));
    expect(changed.status).toBe(409);
    expect(await ExpenseModel.countDocuments()).toBe(1);
  });

  test('Rejects adjustments that would make a share negative', async () => {
    const response = await post(adjustedBill({ shares: [{ userId: ids[0], adjustment: '-50.00' }, { userId: ids[1] }] }));
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/at least 0/);
    expect(await ExpenseModel.countDocuments()).toBe(0);
  });

  test('Stores whole won and rejects fractional amounts', async () => {
    const wonGroup = await GroupModel.create({ name: 'Seoul trip', currency: 'KRW', ownerId: required(ids[0]), memberIds: ids });
    const postWon = (body: object): request.Test => request(app).post(`/api/groups/${wonGroup.id}/expenses`).set('Authorization', auth).send(body);
    const created = await postWon(bill({ amount: '10000' }));
    expect(created.status).toBe(201);
    expect(created.body.expense).toMatchObject({ currency: 'KRW', amountCents: 10000 });
    expect(created.body.expense.shares.map((s: { amountCents: number }) => s.amountCents)).toEqual([3334, 3333, 3333]);
    const fractional = await postWon(bill({ amount: '100.50', requestId: 'submission-won-00002' }));
    expect(fractional.status).toBe(400);
    expect(fractional.body.error).toMatch(/whole amount/);
    expect(await ExpenseModel.countDocuments({ groupId: wonGroup._id })).toBe(1);
  });
});

describe('Unmocked: PUT /api/groups/:groupId/expenses/:expenseId', () => {

  test('rejects an empty expense edit', async () => {
    const id = (await post(bill())).body.expense.id;
    const response = await request(app).put(`/api/groups/${groupId}/expenses/${id}`).set('Authorization', auth);
    expect(response.status).toBe(400);
    expect((await ExpenseModel.findById(id).lean())?.__v).toBe(0);
  });

  test('Edits the original expense and recalculates totals', async () => {
    const original = (await post(bill())).body.expense;
    const updated = await put(original.id, bill({ description: 'Corrected dinner', amount: '12.00', paidBy: ids[1],
      splitMode: 'custom', shares: [{ userId: ids[0], amount: '3.00' }, { userId: ids[1], amount: '9.00' }],
      revision: 0, currency: 'USD', createdBy: ids[2], groupId: '000000000000000000000000',
    }));
    expect(updated.status).toBe(200);
    expect(updated.body.expense).toMatchObject({ id: original.id, description: 'Corrected dinner', amountCents: 1200,
      currency: 'CAD', createdBy: ids[0], createdAt: original.createdAt, paidBy: ids[1], revision: 1, splitMode: 'custom' });
    const res = await summary();
    expect(res.body).toMatchObject({ totalCents: 1200, expenseCount: 1 });
    expect(res.body.expenses[0]).toMatchObject({ id: original.id, canEdit: true, revision: 1 });
    expect(res.body.memberShares.find((s: { userId: string }) => s.userId === ids[1]).amountCents).toBe(900);
    expect(await ExpenseModel.countDocuments()).toBe(1);
    expect((await ExpenseModel.findById(original.id))?.updatedBy?.toString()).toBe(ids[0]);
    // Retrying the old create request must not add a second bill after an edit.
    expect((await post(bill())).status).toBe(409);
  });

  test('Edits the tax and tip breakdown', async () => {
    const input = bill({ subtotal: '10.00', tax: '1.23', tip: '1.50', amount: '12.73' });
    const saved = await post(input);
    const changed = await put(saved.body.expense.id, { ...input, revision: 0, tax: '2.00', amount: '13.50' });
    expect(changed.status).toBe(200);
    const res = await summary();
    expect(res.body.expenses[0]).toMatchObject({ subtotalCents: 1000, taxCents: 200, tipCents: 150, amountCents: 1350 });
    expect(res.body.totalCents).toBe(1350);
  });

  test('Rejects a stale edit of a meal calculation', async () => {
    const { payload } = mealBill();
    const saved = await post(payload);
    expect((await put(saved.body.expense.id, { ...payload, description: 'Changed', revision: 0 })).status).toBe(200);
    expect((await put(saved.body.expense.id, { ...payload, description: 'Stale edit', revision: 0 })).status).toBe(409);
  });

  test('Only the creator or group owner can edit', async () => {
    const ownerBill = (await post(bill())).body.expense;
    const memberSummary = await request(app).get(`/api/groups/${groupId}/summary`).set('Authorization', memberAuth);
    expect(memberSummary.body.expenses[0].canEdit).toBe(false);
    expect((await put(ownerBill.id, bill({ amount: '12.00', revision: 0 }), memberAuth)).status).toBe(403);
    const memberBill = (await post(bill(), memberAuth)).body.expense;
    expect((await put(memberBill.id, bill({ amount: '12.00', revision: 0 }), memberAuth)).status).toBe(200);
    expect((await put(memberBill.id, bill({ amount: '14.00', revision: 1 }), auth)).status).toBe(200);
    const stored = await ExpenseModel.findById(memberBill.id);
    expect(stored?.createdBy.toString()).toBe(ids[1]);
    expect(stored?.updatedBy?.toString()).toBe(ids[0]);
  });

  test('Requires membership and an expense belonging to the route group', async () => {
    const original = (await post(bill())).body.expense;
    const input = bill({ amount: '12.00', revision: 0 });
    expect((await put(original.id, input, outsiderAuth)).status).toBe(404);
    expect((await put('not-an-id', input)).status).toBe(404);
    expect((await put('000000000000000000000000', input)).status).toBe(404);
    expect((await put(encodeURIComponent('{"$ne":null}'), {})).status).toBe(404);
    const other = await GroupModel.create({ name: 'Another group', currency: 'CAD', ownerId: required(ids[0]), memberIds: ids });
    expect((await put(original.id, input, auth, other.id)).status).toBe(404);
    expect((await ExpenseModel.findById(original.id))?.amountCents).toBe(1000);
  });

  test('Invalid edits leave the original intact', async () => {
    const original = (await post(bill())).body.expense;
    for (const overrides of [
      { revision: undefined }, { revision: -1 }, { revision: '0' }, { revision: 0.5 },
      { amount: '0' }, { amount: '1.001' }, { description: ' ' }, { paidBy: 'outsider' },
      { shares: [] }, { shares: [{ userId: ids[0] }, { userId: ids[0] }] },
      { splitMode: 'custom', shares: [{ userId: ids[0], amount: '9.99' }] },
    ]) expect((await put(original.id, bill({ revision: 0, ...overrides }))).status).toBe(400);
    const stored = await ExpenseModel.findById(original.id);
    expect(stored?.amountCents).toBe(1000);
    expect(stored?.__v).toBe(0);
    expect(stored?.shares.reduce((sum, share) => sum + share.amountCents, 0)).toBe(1000);
  });

  test('Concurrent edits cannot overwrite one another', async () => {
    const original = (await post(bill())).body.expense;
    const amounts = ['12.00', '14.00'];
    const attempts = await Promise.all(amounts.map(async amount => {
      const input = bill({ amount, revision: 0 });
      const response = await put(original.id, input);
      return { input, status: response.status, amount };
    }));
    expect(attempts).toContainEqual(expect.objectContaining({ status: 409 }));
    const winner = required(attempts.find(attempt => attempt.status === 200));
    const retry = await put(original.id, winner.input);
    expect(retry.status).toBe(200);
    expect(retry.body.expense).toMatchObject({ id: original.id, revision: 1, amountCents: Number(winner.amount) * 100 });
    expect(await ExpenseModel.countDocuments()).toBe(1);
    expect((await ExpenseModel.findById(original.id))?.__v).toBe(1);
  });

  test('Existing records without a version field can still be edited', async () => {
    const original = (await post(bill())).body.expense;
    const stored = await ExpenseModel.findById(original.id);
    await ExpenseModel.collection.updateOne({ _id: required(stored)._id }, { $unset: { __v: '' } });
    expect((await summary()).body.expenses[0].revision).toBe(0);
    const updated = await put(original.id, bill({ amount: '11.00', revision: 0 }));
    expect(updated.status).toBe(200);
    expect(updated.body.expense).toMatchObject({ id: original.id, amountCents: 1100, revision: 1 });
  });

  test('Switches split modes and recalculates percentages', async () => {
    const original = (await post(bill())).body.expense;
    const changed = await put(original.id, percentageBill({ revision: 0 }));
    expect(changed.status).toBe(200);
    expect(changed.body.expense).toMatchObject({ id: original.id, splitMode: 'percentage', revision: 1 });
    const resized = await put(original.id, percentageBill({ revision: 1, amount: '12.00' }));
    expect(resized.status).toBe(200);
    expect(resized.body.expense.shares.map((share: { amountCents: number }) => share.amountCents)).toEqual([400, 400, 400]);
    expect(resized.body.expense.shares.map((share: { percentageBasisPoints: number }) => share.percentageBasisPoints)).toEqual([3333, 3333, 3334]);
    const custom = await put(original.id, bill({ revision: 2, splitMode: 'custom', shares: [{ userId: ids[0], amount: '10.00' }] }));
    expect(custom.status).toBe(200);
    expect(custom.body.expense.shares).toEqual([{ userId: ids[0], amountCents: 1000 }]);
    expect((await ExpenseModel.findById(original.id))?.shares[0]?.percentageBasisPoints).toBeUndefined();
    expect(await ExpenseModel.countDocuments()).toBe(1);
  });

  test('Persists percentage-only changes and replays identical edits', async () => {
    const original = (await post(percentageBill({ amount: '0.01', shares: [
      { userId: ids[0], percentage: '50' }, { userId: ids[1], percentage: '50' },
    ] }))).body.expense;
    const edit = percentageBill({ revision: 0, amount: '0.01', shares: [
      { userId: ids[0], percentage: '60' }, { userId: ids[1], percentage: '40' },
    ] });
    const changed = await put(original.id, edit);
    expect(changed.status).toBe(200);
    expect(changed.body.expense.revision).toBe(1);
    expect(changed.body.expense.shares.map((share: { percentageBasisPoints: number }) => share.percentageBasisPoints)).toEqual([6000, 4000]);
    const retry = await put(original.id, edit);
    expect(retry.status).toBe(200);
    expect(retry.body.expense.revision).toBe(1);
  });

  test('Preserves the saved expense when percentages do not total 100%', async () => {
    const original = (await post(percentageBill())).body.expense;
    const before = await ExpenseModel.findById(original.id).lean();
    const response = await put(original.id, percentageBill({ revision: 0, shares: [{ userId: ids[0], percentage: '90' }] }));
    expect(response.status).toBe(400);
    expect(await ExpenseModel.findById(original.id).lean()).toEqual(before);
  });

  test('Switches a bill to adjusted and re-splits the remainder', async () => {
    const original = (await post(bill())).body.expense;
    const changed = await put(original.id, adjustedBill({ revision: 0 }));
    expect(changed.status).toBe(200);
    expect(changed.body.expense).toMatchObject({ id: original.id, splitMode: 'adjusted', revision: 1 });
    const resized = await put(original.id, adjustedBill({ revision: 1, amount: '46.00' }));
    expect(resized.status).toBe(200);
    expect(resized.body.expense.shares.map((share: { amountCents: number }) => share.amountCents)).toEqual([1334, 2133, 1133]);
    expect((await put(original.id, bill({ revision: 2 }))).status).toBe(200);
    expect((await ExpenseModel.findById(original.id))?.shares[0]?.adjustmentCents).toBeUndefined();
  });

  // then a stale description edit, then an amount change
  // writes nothing; changing the amount would need the departed member in the split and is refused
  test.each(['owner', 'departing member'])('Renames a bill paid by the %s without reallocating its shares', async payer => {
    const paidBy = payer === 'owner' ? ids[0] : ids[1];
    const created = await post(bill({ description: 'Dinner', amount: '60.00', paidBy, requestId: 'historical-dinner-01',
      shares: [{ userId: ids[0] }, { userId: ids[1] }] }));
    expect(created.status).toBe(201);
    const saved = created.body.expense;
    expect((await request(app).post(`/api/groups/${groupId}/leave`).set('Authorization', memberAuth)).status).toBe(200);
    const rename = { description: 'Team dinner', revision: saved.revision };
    expect((await put(saved.id, rename)).status).toBe(200);
    expect((await put(saved.id, rename)).status).toBe(200);
    expect((await put(saved.id, { ...rename, description: 'Stale edit' })).status).toBe(409);
    expect((await put(saved.id, { ...rename, revision: saved.revision + 1, amount: '90.00' })).status).toBe(400);
    const stored = await ExpenseModel.findById(saved.id).lean();
    expect(stored).toMatchObject({ description: 'Team dinner', amountCents: 6000, __v: saved.revision + 1 });
    expect(stored?.paidBy.toString()).toBe(paidBy);
    expect(stored?.shares.map(share => [share.userId.toString(), share.amountCents]))
      .toEqual(expect.arrayContaining([[ids[0], 3000], [ids[1], 3000]]));
    expect(stored?.shares).toHaveLength(2);
  });
});

describe('Unmocked: DELETE /api/groups/:groupId/expenses/:expenseId', () => {

  // A split remains finalized after its posted expense is removed from the ledger.
  test('allows the owner to delete a finalized allocation with the current revision', async () => {
    const created = await post(bill());
    const id = created.body.expense.id;
    await ExpenseModel.updateOne({ _id: id }, { splitSessionId: groupId });
    const remove = (expense: string): request.Test => request(app).delete(`/api/groups/${groupId}/expenses/${expense}?revision=0`).set('Authorization', auth);
    expect((await remove('invalid')).status).toBe(404);
    expect((await summary(auth)).body.expenses[0]).toMatchObject({ canEdit: false, canDelete: true });
    expect((await summary(memberAuth)).body.expenses[0].canDelete).toBe(false);
    expect((await remove(requiredString(id))).status).toBe(204);
    expect((await summary(auth)).body).toMatchObject({ expenses: [], expenseCount: 0, totalCents: 0 });
    expect((await remove(requiredString(id))).status).toBe(404);
  });

  test('Deletes at the current revision and notifies only committed changes', async () => {
    const changes: unknown[] = [];
    const listener = (change: unknown) => changes.push(change);
    groupMembershipEvents.on('groupChanged', listener);
    try {
      const saved = await post(bill());
      const id = saved.body.expense.id;
      expect(changes).toEqual([{ groupId, type: 'expense-added' }]);
      expect((await put(id, bill({ description: 'Lunch', revision: 0 }))).status).toBe(200);
      const remove = (revision: number, token = auth): request.Test => request(app).delete(`/api/groups/${groupId}/expenses/${id}?revision=${revision}`).set('Authorization', token);
      expect((await remove(1, memberAuth)).status).toBe(403);
      expect((await remove(0)).status).toBe(409);
      expect(changes).toHaveLength(2);
      expect((await remove(1)).status).toBe(204);
      expect(changes).toEqual(['expense-added', 'expense-updated', 'expense-deleted'].map(type => ({ groupId, type })));
      expect((await summary()).body).toMatchObject({ totalCents: 0, expenseCount: 0, expenses: [] });
    } finally { groupMembershipEvents.off('groupChanged', listener); }
  });

  test('Requires a revision and an existing expense', async () => {
    const id = (await post(bill())).body.expense.id;
    expect((await request(app).delete(`/api/groups/${groupId}/expenses/${id}`).set('Authorization', auth)).status).toBe(400);
    expect((await request(app).delete(`/api/groups/${groupId}/expenses/000000000000000000000000?revision=0`).set('Authorization', auth)).status).toBe(404);
    expect(await ExpenseModel.countDocuments()).toBe(1);
  });
});
