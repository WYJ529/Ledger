import request from 'supertest';
import { ExpenseModel, groupMembershipEvents } from '../../src/groupStore';
import { SplitSessionModel } from '../../src/splitSessionStore';
import { splitSessionEvents } from '../../src/splitSessions';
import { expectDatabaseError, failNextFindOne, useGroupApiFixture } from '../helpers/groupApiFixture';
import { requiredString } from '../helpers/testUtils';

const fixture = useGroupApiFixture();

function startBody(requestId = 'split-mock-start-0001') {
  return {
    reviewed: true, requestId, description: 'Dinner', amountCents: 1800, paidBy: fixture.ownerId,
    units: [
      { unitId: 'burger-1', description: 'Burger', amountCents: 1200 },
      { unitId: 'fries-1', description: 'Fries', amountCents: 600 },
    ],
  };
}

const start = (body = startBody()) =>
  request(fixture.app).post(`/api/groups/${fixture.groupId}/split-sessions`).set('Authorization', fixture.ownerAuth).send(body);
const claim = (sessionId: string, unitId = 'burger-1', action = 'claim', auth = fixture.ownerAuth) =>
  request(fixture.app).post(`/api/split-sessions/${sessionId}/claims`).set('Authorization', auth).send({ unitId, action });
const finalize = (sessionId: string, auth = fixture.ownerAuth) =>
  request(fixture.app).post(`/api/split-sessions/${sessionId}/finalize`).set('Authorization', auth).send({});

async function claimedSession() {
  const created = await start();
  expect(created.status).toBe(201);
  const id = requiredString(created.body.session.id);
  expect((await claim(id, 'burger-1', 'claim', fixture.ownerAuth)).status).toBe(200);
  expect((await claim(id, 'fries-1', 'claim', fixture.memberAuth)).status).toBe(200);
  return id;
}

describe('Mocked: split sessions fault injection', () => {
  test('reports unexpected database errors on session creation', async () => {
    jest.spyOn(SplitSessionModel, 'create').mockRejectedValueOnce(new Error('insert failed'));
    expectDatabaseError(await start());
  });

  test('replays cleanly when a concurrent create hits duplicate key 11000', async () => {
    const first = await start();
    expect(first.status).toBe(201);
    const q = SplitSessionModel.findOne();
    jest.spyOn(q, 'lean').mockResolvedValueOnce(null);
    jest.spyOn(SplitSessionModel, 'findOne').mockReturnValueOnce(q);
    const replay = await start();
    expect(replay.status).toBe(200);
    expect(replay.body.session.id).toBe(first.body.session.id);
  });

  test('rethrows when duplicate key lookup finds no existing session', async () => {
    const q1 = SplitSessionModel.findOne();
    jest.spyOn(q1, 'lean').mockResolvedValueOnce(null);
    const q2 = SplitSessionModel.findOne();
    jest.spyOn(q2, 'lean').mockResolvedValueOnce(null);
    jest.spyOn(SplitSessionModel, 'findOne').mockReturnValueOnce(q1).mockReturnValueOnce(q2);
    jest.spyOn(SplitSessionModel, 'create').mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }));
    expectDatabaseError(await start());
  });

  test('commits creation even when the live event publisher throws', async () => {
    jest.spyOn(splitSessionEvents, 'emit').mockImplementationOnce(() => { throw new Error('transport'); });
    const res = await start();
    expect(res.status).toBe(201);
  });

  test('reports snapshot query failures cleanly', async () => {
    const q = SplitSessionModel.find();
    jest.spyOn(q, 'lean').mockRejectedValueOnce(new Error('read failed'));
    jest.spyOn(SplitSessionModel, 'find').mockReturnValueOnce(q);
    expectDatabaseError(await request(fixture.app).get(`/api/groups/${fixture.groupId}/snapshot`).set('Authorization', fixture.ownerAuth));
  });

  test('reports unexpected database error on claim update', async () => {
    const created = await start();
    const q = SplitSessionModel.findOneAndUpdate();
    jest.spyOn(q, 'lean').mockRejectedValueOnce(new Error('write failed'));
    jest.spyOn(SplitSessionModel, 'findOneAndUpdate').mockReturnValueOnce(q);
    expectDatabaseError(await claim(requiredString(created.body.session.id)));
  });

  test('handles concurrent claim race when conditional update returns null', async () => {
    const created = await start();
    const id = requiredString(created.body.session.id);
    const q = SplitSessionModel.findOneAndUpdate();
    jest.spyOn(q, 'lean').mockResolvedValueOnce(null);
    jest.spyOn(SplitSessionModel, 'findOneAndUpdate').mockReturnValueOnce(q);
    const res = await claim(id);
    expect(res.status).toBe(409);
    expect(res.body.session.id).toBe(id);
  });

  test('handles missing session fallback during claim race', async () => {
    const created = await start();
    const id = requiredString(created.body.session.id);
    const q = SplitSessionModel.findOneAndUpdate();
    jest.spyOn(q, 'lean').mockResolvedValueOnce(null);
    jest.spyOn(SplitSessionModel, 'findOneAndUpdate').mockReturnValueOnce(q);
    const realFindById = SplitSessionModel.findById.bind(SplitSessionModel);
    const emptyQuery = SplitSessionModel.findById(id);
    jest.spyOn(emptyQuery, 'lean').mockResolvedValueOnce(null);
    jest.spyOn(SplitSessionModel, 'findById').mockImplementationOnce(realFindById).mockReturnValueOnce(emptyQuery);
    const res = await claim(id);
    expect(res.status).toBe(409);
  });

  test('reports unexpected expense insert failure during finalization', async () => {
    const id = await claimedSession();
    jest.spyOn(ExpenseModel, 'create').mockRejectedValueOnce(new Error('expense write failed'));
    expectDatabaseError(await finalize(id));
  });

  test('recovers when finalization hits duplicate expense key 11000', async () => {
    const id = await claimedSession();
    const existing = await ExpenseModel.create({
      groupId: fixture.groupId, description: 'Dinner', amountCents: 1800, subtotalCents: 1800, taxCents: 0, tipCents: 0,
      currency: 'CAD', paidBy: fixture.ownerId, createdBy: fixture.ownerId, splitMode: 'custom',
      shares: [{ userId: fixture.ownerId, amountCents: 1200 }, { userId: fixture.memberId, amountCents: 600 }],
      requestId: `split-session-${id}`, splitSessionId: id,
    });
    const res = await finalize(id);
    expect(res.status).toBe(200);
    expect(res.body.expense.id).toBe(existing.id);
  });

  test('rethrows when duplicate expense lookup fails during finalization', async () => {
    const id = await claimedSession();
    jest.spyOn(ExpenseModel, 'create').mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }));
    failNextFindOne(ExpenseModel);
    expectDatabaseError(await finalize(id));
  });

  test('returns 409 if session was finalized concurrently before status update', async () => {
    const id = await claimedSession();
    const q = SplitSessionModel.findOneAndUpdate();
    jest.spyOn(q, 'lean').mockResolvedValueOnce(null);
    jest.spyOn(SplitSessionModel, 'findOneAndUpdate').mockReturnValueOnce(q);
    const res = await finalize(id);
    expect(res.status).toBe(409);
  });

  test('commits finalization even when group change publisher throws', async () => {
    const id = await claimedSession();
    jest.spyOn(groupMembershipEvents, 'emit').mockImplementationOnce(() => { throw new Error('transport'); });
    const res = await finalize(id);
    expect(res.status).toBe(200);
    expect(res.body.session.status).toBe('finalized');
  });
});
