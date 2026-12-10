import request from 'supertest';
import { GroupInvitationModel, GroupModel, groupMembershipEvents } from '../../src/groupStore';
import { databaseFailure, expectDatabaseError, failNextFindOne, useGroupApiFixture } from '../helpers/groupApiFixture';

// Mocked component: MongoDB group and invitation model calls are replaced with jest spies that reject or return null.
const fixture = useGroupApiFixture();

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('POST /api/groups faults', () => {
  test('Does not report success when group persistence fails', async () => {
    const create = jest.spyOn(GroupModel, 'create').mockRejectedValueOnce(databaseFailure());
    const response = await request(fixture.app).post('/api/groups').set('Authorization', fixture.ownerAuth)
      .send({ name: 'New group', currency: 'CAD', requestId: 'new-group-api-request' });
    expectDatabaseError(response);
    expect(create).toHaveBeenCalledTimes(1);
    expect(await GroupModel.countDocuments()).toBe(1);
    expect(await GroupInvitationModel.countDocuments()).toBe(1);
  });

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

describe('PUT /api/groups/:groupId/name & DELETE /api/groups/:groupId faults', () => {
  test('Preserves the group when renaming fails', async () => {
    const before = await GroupModel.findById(fixture.groupId).lean();
    const update = jest.spyOn(GroupModel, 'findOneAndUpdate').mockRejectedValueOnce(databaseFailure());
    const response = await request(fixture.app).put(`/api/groups/${fixture.groupId}/name`)
      .set('Authorization', fixture.memberAuth).send({ name: 'Changed name' });
    expectDatabaseError(response);
    expect(update).toHaveBeenCalledTimes(1);
    expect(await GroupModel.findById(fixture.groupId).lean()).toEqual(before);
  });

  test('Handles a group disappearing before the rename commits', async () => {
    jest.spyOn(GroupModel, 'findOneAndUpdate').mockResolvedValueOnce(null);
    const response = await request(fixture.app).put(`/api/groups/${fixture.groupId}/name`)
      .set('Authorization', fixture.ownerAuth).send({ name: 'Changed name' });
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'Group not found.' });
    expect((await GroupModel.findById(fixture.groupId))?.name).toBe('API test group');
  });

  test('does not announce a concurrent deletion twice', async () => {
    jest.spyOn(GroupModel, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 } as never);
    const publish = jest.spyOn(groupMembershipEvents, 'emit');
    const response = await request(fixture.app).delete(`/api/groups/${fixture.groupId}`).set('Authorization', fixture.ownerAuth);
    expect(response.status).toBe(204);
    expect(publish).not.toHaveBeenCalled();
  });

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

describe('Group invitation faults', () => {
  test('Distinguishes a failed lookup from an unavailable invitation', async () => {
    const find = failNextFindOne(GroupInvitationModel);
    const response = await request(fixture.app).get(`/api/groups/invitations/${fixture.invitationToken}`)
      .set('Authorization', fixture.inviteeAuth);
    expectDatabaseError(response);
    expect(find).toHaveBeenCalledTimes(1);
    expect((await GroupModel.findById(fixture.groupId))?.memberIds.map(String)).toEqual([fixture.ownerId, fixture.memberId]);
  });

  test('Allows a failed membership write to be retried without duplicates', async () => {
    const publish = jest.spyOn(groupMembershipEvents, 'emit');
    const update = jest.spyOn(GroupModel, 'findOneAndUpdate').mockRejectedValueOnce(databaseFailure());
    const accept = (): request.Test => request(fixture.app).post(`/api/groups/invitations/${fixture.invitationToken}/accept`)
      .set('Authorization', fixture.inviteeAuth);
    expectDatabaseError(await accept());
    expect(publish).not.toHaveBeenCalled();
    expect((await GroupModel.findById(fixture.groupId))?.memberIds.map(String)).toEqual([fixture.ownerId, fixture.memberId]);
    const retry = await accept();
    expect(retry.status).toBe(200);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith('changed', { groupId: fixture.groupId, type: 'joined' });
    expect(update).toHaveBeenCalledTimes(2);
    const members = (await GroupModel.findById(fixture.groupId))?.memberIds.map(String);
    expect(members).toHaveLength(3);
    expect(members?.filter(id => id === fixture.inviteeId)).toHaveLength(1);
  });

  test('Does not describe a deleted group as merely full', async () => {
    jest.spyOn(GroupModel, 'findOneAndUpdate').mockResolvedValueOnce(null);
    const exists = jest.spyOn(GroupModel, 'exists').mockResolvedValueOnce(null);
    const response = await request(fixture.app).post(`/api/groups/invitations/${fixture.invitationToken}/accept`)
      .set('Authorization', fixture.inviteeAuth);
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'Group not found.' });
    expect(exists).toHaveBeenCalledTimes(1);
    expect((await GroupModel.findById(fixture.groupId))?.memberIds).toHaveLength(2);
  });

  test('Does not return an invitation that could not be stored', async () => {
    const create = jest.spyOn(GroupInvitationModel, 'create').mockRejectedValueOnce(databaseFailure());
    const response = await request(fixture.app).post(`/api/groups/${fixture.groupId}/invitations`)
      .set('Authorization', fixture.memberAuth);
    expectDatabaseError(response);
    expect(create).toHaveBeenCalledTimes(1);
    expect(response.body).not.toHaveProperty('invitation');
    expect(await GroupInvitationModel.countDocuments()).toBe(1);
  });

  test('Does not serve an invitation page when invitation or group lookup fails', async () => {
    failNextFindOne(GroupInvitationModel);
    const invPage = await request(fixture.app).get(`/invite/${fixture.invitationToken}`);
    expect(invPage.status).toBe(500);
    expect(invPage.text).not.toContain('ledger://invite/');
    failNextFindOne(GroupModel);
    const grpPage = await request(fixture.app).get(`/invite/${fixture.invitationToken}`);
    expect(grpPage.status).toBe(500);
    expect(grpPage.text).not.toContain('API test group');
  });
});
