import request from 'supertest';
import { GroupInvitationModel, GroupModel, groupMembershipEvents } from '../../src/groupStore';
import { databaseFailure, expectDatabaseError, useGroupApiFixture } from '../helpers/groupApiFixture';

// Mocked component: MongoDB group and invitation model calls are replaced with jest spies that reject or return null.
const fixture = useGroupApiFixture();

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

// Interface POST /api/groups
describe('Mocked: POST /api/groups', () => {
  // Input: valid group; mock: the group insert rejects
  // Expected status code: 500
  // Expected behavior: success is not reported; no group or invitation is added
  // Expected output: { error: "Something went wrong. Please try again." }
  test('Does not report success when group persistence fails', async () => {
    const create = jest.spyOn(GroupModel, 'create').mockRejectedValueOnce(databaseFailure());
    const response = await request(fixture.app).post('/api/groups').set('Authorization', fixture.ownerAuth)
      .send({ name: 'New group', currency: 'CAD', requestId: 'new-group-api-request' });
    expectDatabaseError(response);
    expect(create).toHaveBeenCalledTimes(1);
    expect(await GroupModel.countDocuments()).toBe(1);
    expect(await GroupInvitationModel.countDocuments()).toBe(1);
  });

  // Input: the same creation retried after the invitation insert failed; mock: first invitation insert rejects
  // Expected status code: 500, then 200
  // Expected behavior: the retry completes the partial creation without duplicating the group
  // Expected output: { group, invitation } with the originally saved group ID
  test('Recovers a partially completed creation without duplicating the group', async () => {
    const createInvitation = jest.spyOn(GroupInvitationModel, 'create').mockRejectedValueOnce(databaseFailure());
    const body = { name: 'New group', currency: 'CAD', requestId: 'new-group-api-request' };
    const submit = (): request.Test => request(fixture.app).post('/api/groups').set('Authorization', fixture.ownerAuth).send(body);
    expectDatabaseError(await submit());
    const saved = await GroupModel.findOne({ createRequestId: { $eq: 'new-group-api-request' } }).lean();
    expect(saved).not.toBeNull();
    expect(await GroupInvitationModel.countDocuments()).toBe(1);
    const retry = await submit();
    expect(retry.status).toBe(200);
    expect(retry.body.group.id).toBe(saved?._id.toString());
    expect(retry.body.invitation.deepLink).toMatch(/^ledger:\/\/invite\//);
    expect(createInvitation).toHaveBeenCalledTimes(2);
    expect(await GroupModel.countDocuments()).toBe(2);
    expect(await GroupInvitationModel.countDocuments()).toBe(2);
  });
});

// Interface PUT /api/groups/:groupId/name
describe('Mocked: PUT /api/groups/:groupId/name', () => {
  // Input: valid member and name; mock: the rename write rejects
  // Expected status code: 500
  // Expected behavior: name, currency, owner and members are unchanged
  // Expected output: { error: "Something went wrong. Please try again." }
  test('Preserves the group when renaming fails', async () => {
    const before = await GroupModel.findById(fixture.groupId).lean();
    const update = jest.spyOn(GroupModel, 'findOneAndUpdate').mockRejectedValueOnce(databaseFailure());
    const response = await request(fixture.app).put(`/api/groups/${fixture.groupId}/name`)
      .set('Authorization', fixture.memberAuth).send({ name: 'Changed name' });
    expectDatabaseError(response);
    expect(update).toHaveBeenCalledTimes(1);
    expect(await GroupModel.findById(fixture.groupId).lean()).toEqual(before);
  });

  // Input: valid rename; mock: the conditional write finds no group
  // Expected status code: 404
  // Expected behavior: a group that disappears mid-request is not reported as renamed
  // Expected output: { error: "Group not found." }
  test('Handles a group disappearing before the rename commits', async () => {
    jest.spyOn(GroupModel, 'findOneAndUpdate').mockResolvedValueOnce(null);
    const response = await request(fixture.app).put(`/api/groups/${fixture.groupId}/name`)
      .set('Authorization', fixture.ownerAuth).send({ name: 'Changed name' });
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'Group not found.' });
    expect((await GroupModel.findById(fixture.groupId))?.name).toBe('API test group');
  });
});

// Interface DELETE /api/groups/:groupId
describe('Mocked: DELETE /api/groups/:groupId', () => {

  // Input: another process finishes deletion after the owner is authorized.
  // Expected status code: 204.
  // Expected behavior: acknowledge the idempotent deletion without republishing it.
  // Expected output: no second membership-change event.
  test('does not announce a concurrent deletion twice', async () => {
    jest.spyOn(GroupModel, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 } as never);
    const publish = jest.spyOn(groupMembershipEvents, 'emit');
    const response = await request(fixture.app).delete(`/api/groups/${fixture.groupId}`).set('Authorization', fixture.ownerAuth);
    expect(response.status).toBe(204);
    expect(publish).not.toHaveBeenCalled();
  });

  // Input: owner deletes an active group; mock: the soft-delete write rejects
  // Expected status code: 500
  // Expected behavior: the group stays active and its invitation still works
  // Expected output: { error: "Something went wrong. Please try again." }
  test('Keeps the group accessible when deletion fails', async () => {
    const update = jest.spyOn(GroupModel, 'updateOne').mockRejectedValueOnce(databaseFailure());
    const response = await request(fixture.app).delete(`/api/groups/${fixture.groupId}`)
      .set('Authorization', fixture.ownerAuth);
    expectDatabaseError(response);
    expect(update).toHaveBeenCalledTimes(1);
    expect((await GroupModel.findById(fixture.groupId))?.deletedAt).toBeFalsy();
    const preview = await request(fixture.app).get(`/api/groups/invitations/${fixture.invitationToken}`)
      .set('Authorization', fixture.inviteeAuth);
    expect(preview.status).toBe(200);
  });
});
