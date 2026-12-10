import request from 'supertest';
import { GroupModel, groupMembershipEvents } from '../../src/groupStore';
import { databaseFailure, expectDatabaseError, useGroupApiFixture } from '../helpers/groupApiFixture';

// Mocked component: the MongoDB group membership write (GroupModel.findOneAndUpdate) rejects or returns null.
const fixture = useGroupApiFixture();
beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined); });

const leave = (): request.Test => request(fixture.app).post(`/api/groups/${fixture.groupId}/leave`).set('Authorization', fixture.memberAuth);
const remove = (): request.Test => request(fixture.app).delete(`/api/groups/${fixture.groupId}/members/${fixture.memberId}`).set('Authorization', fixture.ownerAuth);

async function expectFailedWriteLeavesMembership(send: () => request.Test) {
  const publish = jest.spyOn(groupMembershipEvents, 'emit');
  jest.spyOn(GroupModel, 'findOneAndUpdate').mockRejectedValueOnce(databaseFailure());
  expectDatabaseError(await send());
  expect((await GroupModel.findById(fixture.groupId))?.memberIds).toHaveLength(2);
  expect(publish).not.toHaveBeenCalled();
}

describe('Mocked: POST /api/groups/:groupId/leave', () => {
  test('Reports a persistence failure without changing membership', async () => {
    await expectFailedWriteLeavesMembership(leave);
  });

  test('Reports a concurrently deleted group as unavailable', async () => {
    jest.spyOn(GroupModel, 'findOneAndUpdate').mockResolvedValueOnce(null);
    expect((await leave()).status).toBe(404);
  });
});

describe('Mocked: DELETE /api/groups/:groupId/members/:memberId', () => {
  test('Reports a persistence failure without changing membership', async () => {
    await expectFailedWriteLeavesMembership(remove);
  });

  test('Reports a concurrently deleted group as unavailable', async () => {
    jest.spyOn(GroupModel, 'findOneAndUpdate').mockResolvedValueOnce(null);
    expect((await remove()).status).toBe(404);
  });
});
