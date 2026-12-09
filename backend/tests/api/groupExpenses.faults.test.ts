import request from 'supertest';
import { ExpenseModel, GroupModel } from '../../src/groupStore';
import { databaseFailure, expectDatabaseError, useGroupApiFixture } from '../helpers/groupApiFixture';

// Mocked component: MongoDB group and expense model calls are replaced with jest spies that reject or return null.
const fixture = useGroupApiFixture();

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

function bill() {
  return {
    description: 'New dinner', amount: '12.00', paidBy: fixture.ownerId, splitMode: 'equal',
    shares: [{ userId: fixture.ownerId }, { userId: fixture.memberId }], requestId: 'new-expense-api-request',
  };
}
const editUrl = () => `/api/groups/${fixture.groupId}/expenses/${fixture.expenseId}`;

describe('GET /api/groups & GET /api/groups/:groupId/summary faults', () => {
  test('Reports a database failure instead of an empty group list', async () => {
    const query = GroupModel.find();
    jest.spyOn(query, 'exec').mockRejectedValueOnce(databaseFailure());
    const find = jest.spyOn(GroupModel, 'find').mockReturnValueOnce(query);
    const response = await request(fixture.app).get('/api/groups').set('Authorization', fixture.ownerAuth);
    expectDatabaseError(response);
    expect(find).toHaveBeenCalledTimes(1);
    expect(response.body).not.toHaveProperty('groups');
  });

  test.each([false, true])('validates the aggregate result; overflow=%s', async overflow => {
    const query = ExpenseModel.aggregate();
    jest.spyOn(query, 'exec').mockResolvedValueOnce(overflow ? [{ totals: [{ totalCents: 2 ** 53 }] }] : []);
    jest.spyOn(ExpenseModel, 'aggregate').mockReturnValueOnce(query);
    const response = await request(fixture.app).get(`/api/groups/${fixture.groupId}/summary`).set('Authorization', fixture.ownerAuth);
    expect(response.status).toBe(overflow ? 422 : 200);
    if (overflow) expect(response.body.error).toContain('integer range');
    else expect(response.body).toMatchObject({ totalCents: 0, memberShares: [], expenses: [] });
  });

  test('Does not read expenses when membership cannot be established', async () => {
    const query = GroupModel.findOne();
    jest.spyOn(query, 'exec').mockRejectedValueOnce(databaseFailure());
    jest.spyOn(GroupModel, 'findOne').mockReturnValueOnce(query);
    const aggregate = jest.spyOn(ExpenseModel, 'aggregate');
    const response = await request(fixture.app).get(`/api/groups/${fixture.groupId}/summary`).set('Authorization', fixture.ownerAuth);
    expectDatabaseError(response);
    expect(aggregate).not.toHaveBeenCalled();
    expect(response.body).not.toHaveProperty('expenses');
  });

  test('Does not substitute zero totals for a failed aggregation', async () => {
    const query = ExpenseModel.aggregate();
    jest.spyOn(query, 'exec').mockRejectedValueOnce(databaseFailure());
    const aggregate = jest.spyOn(ExpenseModel, 'aggregate').mockReturnValueOnce(query);
    const response = await request(fixture.app).get(`/api/groups/${fixture.groupId}/summary`).set('Authorization', fixture.memberAuth);
    expectDatabaseError(response);
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(response.body).not.toHaveProperty('totalCents');
    expect((await ExpenseModel.findById(fixture.expenseId))?.amountCents).toBe(1000);
  });

  test.each(['invalid', encodeURIComponent('{"$ne":null}'), '000000000000000000000000x'])('Rejects group ID %s without a query', async id => {
    const query = jest.spyOn(GroupModel, 'findOne');
    const response = await request(fixture.app).get(`/api/groups/${id}/summary`).set('Authorization', fixture.ownerAuth);
    expect(response.status).toBe(404);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('POST /api/groups/:groupId/expenses faults', () => {
  test('Persists one bill when a failed save is retried', async () => {
    const create = jest.spyOn(ExpenseModel, 'create').mockRejectedValueOnce(databaseFailure());
    const submit = (): request.Test => request(fixture.app).post(`/api/groups/${fixture.groupId}/expenses`).set('Authorization', fixture.ownerAuth).send(bill());
    expectDatabaseError(await submit());
    expect(await ExpenseModel.countDocuments()).toBe(1);
    const retry = await submit();
    expect(retry.status).toBe(201);
    expect(retry.body.expense).toMatchObject({ amountCents: 1200, currency: 'CAD', createdBy: fixture.ownerId });
    expect(retry.body.expense.shares).toEqual(expect.arrayContaining([
      { userId: fixture.ownerId, amountCents: 600 }, { userId: fixture.memberId, amountCents: 600 },
    ]));
    expect(create).toHaveBeenCalledTimes(2);
    expect(await ExpenseModel.countDocuments()).toBe(2);
  });

  test('Does not acknowledge a duplicate without a stored result', async () => {
    jest.spyOn(ExpenseModel, 'create').mockRejectedValueOnce(Object.assign(databaseFailure(), { code: 11000 }));
    const response = await request(fixture.app).post(`/api/groups/${fixture.groupId}/expenses`).set('Authorization', fixture.ownerAuth).send(bill());
    expectDatabaseError(response);
    expect(response.body).not.toHaveProperty('expense');
    expect(await ExpenseModel.countDocuments()).toBe(1);
  });

  test('Validates allocations before attempting a write', async () => {
    const create = jest.spyOn(ExpenseModel, 'create').mockRejectedValueOnce(databaseFailure());
    const response = await request(fixture.app).post(`/api/groups/${fixture.groupId}/expenses`).set('Authorization', fixture.ownerAuth)
      .send({ ...bill(), splitMode: 'custom', shares: [{ userId: fixture.ownerId, amount: '11.99' }] });
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('add up exactly');
    expect(create).not.toHaveBeenCalled();
    expect(await ExpenseModel.countDocuments()).toBe(1);
  });
});

describe('PUT /api/groups/:groupId/expenses/:expenseId faults', () => {
  test('Preserves the entire expense when an edit fails', async () => {
    const before = await ExpenseModel.findById(fixture.expenseId).lean();
    const update = jest.spyOn(ExpenseModel, 'findOneAndUpdate').mockRejectedValueOnce(databaseFailure());
    const response = await request(fixture.app).put(editUrl()).set('Authorization', fixture.ownerAuth).send({ ...bill(), revision: 0 });
    expectDatabaseError(response);
    expect(update).toHaveBeenCalledTimes(1);
    expect(await ExpenseModel.findById(fixture.expenseId).lean()).toEqual(before);
  });

  test('Reports a concurrent modification instead of overwriting it', async () => {
    jest.spyOn(ExpenseModel, 'findOneAndUpdate').mockResolvedValueOnce(null);
    const response = await request(fixture.app).put(editUrl()).set('Authorization', fixture.ownerAuth).send({ ...bill(), revision: 0 });
    expect(response.status).toBe(409);
    expect(response.body.error).toContain('changed since you opened');
    expect(response.body).not.toHaveProperty('expense');
    const stored = await ExpenseModel.findById(fixture.expenseId);
    expect(stored?.amountCents).toBe(1000);
    expect(stored?.__v).toBe(0);
  });

  test('Checks edit permission before attempting a write', async () => {
    const update = jest.spyOn(ExpenseModel, 'findOneAndUpdate').mockRejectedValueOnce(databaseFailure());
    const response = await request(fixture.app).put(editUrl()).set('Authorization', fixture.memberAuth).send({ ...bill(), revision: 0 });
    expect(response.status).toBe(403);
    expect(response.body.error).toContain('creator or group owner');
    expect(update).not.toHaveBeenCalled();
    expect((await ExpenseModel.findById(fixture.expenseId))?.amountCents).toBe(1000);
  });
});

describe('DELETE /api/groups/:groupId/expenses/:expenseId faults', () => {
  test('Keeps the expense when deletion fails', async () => {
    jest.spyOn(ExpenseModel, 'deleteOne').mockRejectedValueOnce(databaseFailure());
    const response = await request(fixture.app).delete(`${editUrl()}?revision=0`).set('Authorization', fixture.ownerAuth);
    expectDatabaseError(response);
    expect(await ExpenseModel.findById(fixture.expenseId)).not.toBeNull();
  });

  test('Reports a concurrent change instead of a deletion', async () => {
    jest.spyOn(ExpenseModel, 'deleteOne').mockResolvedValueOnce({ acknowledged: true, deletedCount: 0 });
    const response = await request(fixture.app).delete(`${editUrl()}?revision=0`).set('Authorization', fixture.ownerAuth);
    expect(response.status).toBe(409);
    expect(response.body.error).toContain('changed');
    expect(await ExpenseModel.findById(fixture.expenseId)).not.toBeNull();
  });

  test('Does not delete when the expense cannot be read', async () => {
    const query = ExpenseModel.findOne();
    jest.spyOn(query, 'exec').mockRejectedValueOnce(databaseFailure());
    jest.spyOn(ExpenseModel, 'findOne').mockReturnValueOnce(query);
    const remove = jest.spyOn(ExpenseModel, 'deleteOne');
    expectDatabaseError(await request(fixture.app).delete(`${editUrl()}?revision=0`).set('Authorization', fixture.ownerAuth));
    expect(remove).not.toHaveBeenCalled();
  });
});
