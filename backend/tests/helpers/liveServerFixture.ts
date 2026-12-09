import { createServer, type Server as HttpServer } from 'node:http';
import { testDatabase } from './isolatedMongo';
import { requiredString } from './required';
import { Server as SocketServer } from 'socket.io';
import type { Socket } from 'socket.io-client';
import { createApp } from '../../src/app';
import { GroupModel, ExpenseModel, GroupInvitationModel } from '../../src/groupStore';
import { groupMembershipEvents, type GroupMembershipChange } from '../../src/groupStore';
import { attachSplitSessionLive } from '../../src/splitSessionLive';
import { SplitSessionModel } from '../../src/splitSessionStore';
import { startSession } from '../../src/session';
import { mongoSessionStore, mongoUserStore, SessionModel, UserModel } from '../../src/userStore';

export interface TestAccount { id: string; token: string }

/** Current per-test state of the live server; refreshed before every test. */
export const harness = {
  server: undefined as unknown as HttpServer,
  socketServer: undefined as unknown as SocketServer,
  live: undefined as unknown as ReturnType<typeof attachSplitSessionLive>,
  owner: undefined as unknown as TestAccount,
  member: undefined as unknown as TestAccount,
  outsider: undefined as unknown as TestAccount,
  address: '',
  groupId: '',
  membershipChanges: [] as GroupMembershipChange[],
};
let clients: Socket[] = [];
const captureMembership = (change: GroupMembershipChange) => harness.membershipChanges.push(change);

/**
 * A real HTTP app, Socket.IO server, Ledger sessions and an isolated in-memory MongoDB.
 * Each test gets an owner and member in one group plus an outsider.
 */
export function useLiveHarness(databaseName: string) {
  const db = testDatabase(databaseName);
  let activeLive: ReturnType<typeof attachSplitSessionLive> | undefined;
  let closeServer: (() => Promise<void>) | undefined;
  beforeAll(db.connect, 120000);

  beforeEach(async () => {
    clients = [];
    harness.membershipChanges = [];
    groupMembershipEvents.on('changed', captureMembership);
    const accounts = await Promise.all(['owner', 'member', 'outsider'].map(async name => {
      const document = await UserModel.create({ email: `${name}@example.com`, displayName: name });
      const user = await mongoUserStore.findById(requiredString(document.id));
      if (!user) throw new Error('Test account did not persist.');
      return { id: user.id, token: (await startSession(mongoSessionStore, user)).token };
    }));
    [harness.owner, harness.member, harness.outsider] = accounts as [TestAccount, TestAccount, TestAccount];
    const group = await GroupModel.create({
      name: 'Live dinner', currency: 'CAD', ownerId: harness.owner.id, memberIds: [harness.owner.id, harness.member.id],
    });
    harness.groupId = group.id;
    harness.server = createServer(createApp());
    harness.socketServer = new SocketServer(harness.server, { transports: ['websocket'], serveClient: false });
    closeServer = async () => { await harness.socketServer.close(); };
    harness.live = attachSplitSessionLive(harness.socketServer, mongoUserStore, mongoSessionStore);
    activeLive = harness.live;
    await new Promise<void>(resolve => harness.server.listen(0, '127.0.0.1', resolve));
    const bound = harness.server.address();
    if (!bound || typeof bound === 'string') throw new Error('Missing HTTP server port.');
    harness.address = `http://127.0.0.1:${bound.port}`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    activeLive?.close();
    activeLive = undefined;
    groupMembershipEvents.off('changed', captureMembership);
    clients.forEach(client => { client.removeAllListeners(); client.disconnect(); });
    await closeServer?.();
    closeServer = undefined;
    await Promise.all([
      SplitSessionModel.deleteMany({}), ExpenseModel.deleteMany({}), GroupInvitationModel.deleteMany({}), GroupModel.deleteMany({}),
      SessionModel.deleteMany({}), UserModel.deleteMany({}),
    ]);
  });

  afterAll(db.disconnect, 30000);
}

export function trackClient(client: Socket) { clients.push(client); }
