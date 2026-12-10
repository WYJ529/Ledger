import { required } from '../helpers/testUtils';
import { GroupModel } from '../../src/groupStore';
import type { GroupChange, GroupMembershipChange } from '../../src/groupStore';
import type { SplitSessionUpdate } from '../../src/splitSessions';
import { mongoSessionStore } from '../../src/userStore';
import { databaseFailure, failNextFindOne } from '../helpers/groupApiFixture';
import { api, claim, clientFor, collect, connect, createSplit, harness, nextEvent, subscribe, useLiveHarness } from '../helpers/liveHarness';

// The HTTP app, Socket.IO transport and the rest of MongoDB are real.
useLiveHarness('split-session-live-mock-test');
beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined); });

// Fails only the live publisher's roster read, recognised by the fields it selects; HTTP lookups stay real.
function failPublisherGroupLookup() {
  const realFindOne = GroupModel.findOne.bind(GroupModel);
  jest.spyOn(GroupModel, 'findOne').mockImplementation(((...args: Parameters<typeof GroupModel.findOne>) => {
    const query = realFindOne(...args);
    const realSelect = query.select.bind(query);
    jest.spyOn(query, 'select').mockImplementation(((fields: string) => {
      if (fields === 'memberIds deletedAt') jest.spyOn(query, 'exec').mockRejectedValueOnce(databaseFailure());
      return realSelect(fields);
    }) as typeof query.select);
    return query;
  }) as typeof GroupModel.findOne);
}
const publishSettled = () => new Promise(resolve => setTimeout(resolve, 150));

describe('Mocked: Socket.IO /dutch connection', () => {
  test('disconnects when joining the private user room fails', async () => {
    const namespace = harness.socketServer.of('/dutch');
    namespace.prependListener('connection', socket => {
      jest.spyOn(socket, 'join').mockRejectedValueOnce(new Error('room join failed'));
    });
    const client = clientFor(harness.member.token);
    const disconnected = nextEvent<string>(client, 'disconnect');
    client.connect();
    expect(await disconnected).toBe('io server disconnect');
    expect(namespace.sockets.size).toBe(0);
  });

  test.each(['during verification', 'after verification'])('closes a connection %s', async phase => {
    const namespace = harness.socketServer.of('/dutch');
    const client = clientFor(harness.member.token);
    if (phase === 'during verification') {
      const find = mongoSessionStore.find.bind(mongoSessionStore);
      jest.spyOn(mongoSessionStore, 'find').mockImplementationOnce(async key => {
        const session = await find(key);
        harness.live.close();
        return session;
      });
      const error = nextEvent<Error>(client, 'connect_error');
      client.connect();
      expect((await error).message).toBe('Live updates are closed.');
    } else {
      namespace.use((_socket, next) => { harness.live.close(); next(); });
      const disconnected = nextEvent<string>(client, 'disconnect');
      client.connect();
      expect(await disconnected).toBe('io server disconnect');
    }
    expect(namespace.sockets.size).toBe(0);
  });

  test('Refuses the connection when the session store fails', async () => {
    jest.spyOn(mongoSessionStore, 'find').mockRejectedValueOnce(databaseFailure());
    const client = clientFor(harness.member.token);
    const rejected = nextEvent<Error>(client, 'connect_error');
    client.connect();
    expect((await rejected).message).toBe('Authentication unavailable.');
    expect(harness.socketServer.of('/dutch').sockets.size).toBe(0);
  });
});

describe('Mocked: Socket.IO /dutch unsubscribe', () => {
  test('disconnects when leaving a subscribed group fails', async () => {
    const client = await connect(harness.member.token);
    expect((await subscribe(client)).ok).toBe(true);
    const socket = required(harness.socketServer.of('/dutch').sockets.get(required(client.id)));
    const leave = jest.spyOn(socket, 'leave').mockRejectedValueOnce(new Error('room leave failed'));
    const disconnected = nextEvent<string>(client, 'disconnect');
    client.emit('unsubscribe', { groupId: harness.groupId });
    expect(await disconnected).toBe('io server disconnect');
    expect(leave).toHaveBeenCalledWith(harness.groupId);
  });
});

describe('Mocked: Socket.IO /dutch subscribe', () => {
  test('discards an in-flight subscription on shutdown', async () => {
    const client = await connect(harness.member.token);
    const namespace = harness.socketServer.of('/dutch');
    const socket = required(namespace.sockets.get(required(client.id)));
    const find = mongoSessionStore.find.bind(mongoSessionStore);
    jest.spyOn(mongoSessionStore, 'find').mockImplementationOnce(async key => {
      const saved = await find(key);
      harness.live.close();
      return saved;
    });
    const ack = jest.fn();
    const [subscribeListener] = socket.listeners('subscribe');
    const handleSubscription = required(subscribeListener) as (message: { groupId: string }, reply: typeof ack) => Promise<void>;
    await handleSubscription({ groupId: harness.groupId }, ack);
    expect(namespace.adapter.rooms.has(harness.groupId)).toBe(false);
    expect(ack).not.toHaveBeenCalled();
  });

  test('Reports a failed membership lookup and allows a retry', async () => {
    const client = await connect(harness.member.token);
    failNextFindOne(GroupModel);
    expect(await subscribe(client)).toEqual({ ok: false, error: 'Unable to subscribe. Reconnect and retry.' });
    expect(harness.socketServer.of('/dutch').adapter.rooms.get(harness.groupId)).toBeUndefined();
    expect(await subscribe(client)).toEqual({ ok: true, groupId: harness.groupId });
  });

  test('Refuses the subscription when the session re-check fails', async () => {
    const client = await connect(harness.member.token);
    jest.spyOn(mongoSessionStore, 'find').mockRejectedValueOnce(databaseFailure());
    expect(await subscribe(client)).toEqual({ ok: false, error: 'Unable to subscribe. Reconnect and retry.' });
    expect(harness.socketServer.of('/dutch').adapter.rooms.get(harness.groupId)).toBeUndefined();
  });
});

describe('Mocked: Socket.IO /dutch onGroupUpdated', () => {
  test('Sends nothing when publish-time membership cannot be read', async () => {
    const created = await createSplit();
    const client = await connect(harness.member.token);
    expect((await subscribe(client)).ok).toBe(true);
    const received = collect<SplitSessionUpdate>(client, 'onGroupUpdated');
    failPublisherGroupLookup();
    expect((await claim(created.body.session.id as string, harness.member)).status).toBe(200);
    await publishSettled();
    jest.restoreAllMocks();
    const snapshot = await api('get', `/api/groups/${harness.groupId}/snapshot`, harness.member);
    expect(snapshot.body.splitSessions[0]).toMatchObject({ version: 1 });
    expect(received).toEqual([]);
  });
});

describe('Mocked: Socket.IO /dutch onGroupChanged', () => {
  test.each(['missing group', 'deleted group', 'former member', 'already closed', 'closing during delivery'])(
    'withholds a queued change for a %s', async state => {
      const client = await connect(harness.member.token);
      expect((await subscribe(client)).ok).toBe(true);
      const namespace = harness.socketServer.of('/dutch');
      const socket = required(namespace.sockets.get(required(client.id)));
      const broadcast = jest.spyOn(namespace.adapter, 'broadcast');
      const { deliverGroupChange } = harness.live;
      if (state === 'missing group') await GroupModel.deleteOne({ _id: harness.groupId });
      if (state === 'deleted group') await GroupModel.updateOne({ _id: harness.groupId }, { deletedAt: new Date() });
      if (state === 'former member') await GroupModel.updateOne({ _id: harness.groupId }, { $pull: { memberIds: harness.member.id } });
      if (state === 'already closed') harness.live.close();
      if (state === 'closing during delivery') {
        const find = mongoSessionStore.findForBroadcast.bind(mongoSessionStore);
        jest.spyOn(mongoSessionStore, 'findForBroadcast').mockImplementationOnce(async hashes => {
          const sessions = await find(hashes);
          harness.live.close();
          return sessions;
        });
      }
      await deliverGroupChange({ groupId: harness.groupId, type: 'renamed' });
      expect(broadcast).not.toHaveBeenCalledWith(expect.objectContaining({
        data: ['onGroupChanged', expect.anything()],
      }), expect.anything());
      if (state === 'former member') expect(socket.rooms.has(harness.groupId)).toBe(false);
    });

  test('Withholds the event when the subscriber session cannot be verified', async () => {
    const client = await connect(harness.member.token);
    expect((await subscribe(client)).ok).toBe(true);
    const received = collect<GroupChange>(client, 'onGroupChanged');
    jest.spyOn(mongoSessionStore, 'findForBroadcast').mockRejectedValueOnce(databaseFailure());
    expect((await api('put', `/api/groups/${harness.groupId}/name`, harness.owner).send({ name: 'Renamed' })).status).toBe(200);
    await publishSettled();
    jest.restoreAllMocks();
    expect(received).toEqual([]);
    expect((await api('get', `/api/groups/${harness.groupId}/summary`, harness.member)).body.group.name).toBe('Renamed');
  });
});

describe('Mocked: Socket.IO /dutch onGroupMembershipChanged', () => {
  test('Sends nothing when the group cannot be read, leaving the roster authoritative', async () => {
    const client = await connect(harness.owner.token);
    expect((await subscribe(client)).ok).toBe(true);
    const received = collect<GroupMembershipChange>(client, 'onGroupMembershipChanged');
    failPublisherGroupLookup();
    expect((await api('delete', `/api/groups/${harness.groupId}/members/${harness.member.id}`, harness.owner)).status).toBe(204);
    await publishSettled();
    jest.restoreAllMocks();
    expect(received).toEqual([]);
    expect((await api('get', `/api/groups/${harness.groupId}/summary`, harness.owner)).body.group.memberCount).toBe(1);
  });
});
