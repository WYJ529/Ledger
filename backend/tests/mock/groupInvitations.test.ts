import request from 'supertest';
import { GroupInvitationModel, GroupModel, groupMembershipEvents } from '../../src/groupStore';
import { databaseFailure, expectDatabaseError, failNextFindOne, useGroupApiFixture } from '../helpers/groupApiFixture';

// Mocked component: MongoDB group and invitation model calls are replaced with jest spies that reject or return null.
const fixture = useGroupApiFixture();

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

// Interface GET /api/groups/invitations/:token
describe('Mocked: GET /api/groups/invitations/:token', () => {
  // Input: valid invitation and invitee; mock: the invitation lookup rejects
  // Expected status code: 500
  // Expected behavior: a failed lookup is not reported as an expired link; membership is unchanged
  // Expected output: { error: "Something went wrong. Please try again." }
  test('Distinguishes a failed lookup from an unavailable invitation', async () => {
    const find = failNextFindOne(GroupInvitationModel);
    const response = await request(fixture.app).get(`/api/groups/invitations/${fixture.invitationToken}`)
      .set('Authorization', fixture.inviteeAuth);
    expectDatabaseError(response);
    expect(find).toHaveBeenCalledTimes(1);
    expect((await GroupModel.findById(fixture.groupId))?.memberIds.map(String)).toEqual([fixture.ownerId, fixture.memberId]);
  });
});

// Interface POST /api/groups/invitations/:token/accept
describe('Mocked: POST /api/groups/invitations/:token/accept', () => {
  // Input: valid invitation for a new member; mock: the atomic membership write rejects once
  // Expected status code: 500, then 200 on retry
  // Expected behavior: membership is unchanged after the failure; the retry joins once and publishes one event
  // Expected output: { group }; the member appears once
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

  // Input: valid invitation; mock: the conditional write finds no group and the existence check returns null
  // Expected status code: 404
  // Expected behavior: a group deleted mid-request is reported as missing, not full
  // Expected output: { error: "Group not found." }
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
});

// Interface POST /api/groups/:groupId/invitations
describe('Mocked: POST /api/groups/:groupId/invitations', () => {
  // Input: active member; mock: the invitation insert rejects
  // Expected status code: 500
  // Expected behavior: no link is returned or stored
  // Expected output: { error: "Something went wrong. Please try again." }
  test('Does not return an invitation that could not be stored', async () => {
    const create = jest.spyOn(GroupInvitationModel, 'create').mockRejectedValueOnce(databaseFailure());
    const response = await request(fixture.app).post(`/api/groups/${fixture.groupId}/invitations`)
      .set('Authorization', fixture.memberAuth);
    expectDatabaseError(response);
    expect(create).toHaveBeenCalledTimes(1);
    expect(response.body).not.toHaveProperty('invitation');
    expect(await GroupInvitationModel.countDocuments()).toBe(1);
  });
});

// Interface GET /invite/:token
describe('Mocked: GET /invite/:token', () => {
  // Input: valid invitation token; mock: the invitation lookup rejects
  // Expected status code: 500
  // Expected behavior: no invitation page or app link is served
  // Expected output: { error: "Something went wrong. Please try again." }
  test('Does not serve an invitation page when the lookup fails', async () => {
    failNextFindOne(GroupInvitationModel);
    const page = await request(fixture.app).get(`/invite/${fixture.invitationToken}`);
    expect(page.status).toBe(500);
    expect(page.text).not.toContain('ledger://invite/');
  });

  // Input: valid invitation token; mock: the inviter's group membership lookup rejects
  // Expected status code: 500
  // Expected behavior: the group name is not disclosed
  // Expected output: { error: "Something went wrong. Please try again." }
  test('Does not disclose the group when its lookup fails', async () => {
    failNextFindOne(GroupModel);
    const page = await request(fixture.app).get(`/invite/${fixture.invitationToken}`);
    expect(page.status).toBe(500);
    expect(page.text).not.toContain('API test group');
  });
});
