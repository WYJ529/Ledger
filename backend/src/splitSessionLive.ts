import { type Server } from 'socket.io';
import { Types } from 'mongoose';
import { GroupModel, findMemberGroup, groupMembershipEvents, type GroupMembershipChange, type GroupChange } from './groupStore';
import { authenticateSession, bearerToken, isSessionToken, validSession } from './session';
import { splitSessionEvents, type SplitSessionUpdate } from './splitSessions';
import { type LiveSessionStore, type UserStore } from './userStore';

// The handshake sets both identity fields before a socket can subscribe.
interface SubscribedSocket {
  readonly id: string;
  readonly data: { userId: string; tokenHash: string };
  leave(room: string): void;
  disconnect(close: boolean): void;
}

/** Authenticated Socket.IO delivery for committed split-session changes. */
export function attachSplitSessionLive(io: Server, users: UserStore, sessions: LiveSessionStore) {
  const namespace = io.of('/dutch');
  let closed = false;
  const isClosed = () => closed;
  namespace.use((socket, next) => {
    if (isClosed()) { next(new Error('Live updates are closed.')); return; }
    const auth: unknown = socket.handshake.auth;
    const authToken = auth && typeof auth === 'object' && 'token' in auth ? auth.token : undefined;
    const token = typeof authToken === 'string' ? authToken : bearerToken(socket.handshake.headers.authorization);
    if (!isSessionToken(token)) { next(new Error('Authentication required.')); return; }
    authenticateSession(users, sessions, token).then(identity => {
      if (!identity) { next(new Error('Session expired.')); return; }
      if (isClosed()) { next(new Error('Live updates are closed.')); return; }
      socket.data.userId = identity.user.id;
      socket.data.tokenHash = identity.tokenHash;
      next();
    }).catch(() => { next(new Error('Authentication unavailable.')); });
  });

  namespace.on('connection', socket => {
    if (isClosed()) { socket.disconnect(); return; }
    // Private server-assigned room: invalidate all devices of a removed member,
    // even if a concurrent data broadcast already removed their group-room entry.
    Promise.resolve(socket.join(`user:${String(socket.data.userId)}`)).catch(() => { socket.disconnect(true); });
    socket.on('subscribe', async (payload: unknown, acknowledge?: unknown) => {
      // Every event argument is client-controlled; only Socket.IO acknowledgement functions are callable.
      const reply = (result: unknown) => {
        if (typeof acknowledge !== 'function') return;
        try { acknowledge(result); } catch {
          // A failed acknowledgement transport must not reject the asynchronous event listener.
        }
      };
      const groupId = payload && typeof payload === 'object' ? (payload as { groupId?: unknown }).groupId : null;
      const userId = socket.data.userId;
      try {
        const saved = await validSession(sessions, String(socket.data.tokenHash), String(userId));
        if (!saved ||
            typeof userId !== 'string' || !Types.ObjectId.isValid(userId)) {
          reply({ ok: false, error: 'Session expired.' });
          socket.disconnect(true);
          return;
        }
        if (typeof groupId !== 'string' || !Types.ObjectId.isValid(groupId)) {
          reply({ ok: false, error: 'Group not found.' });
          return;
        }
        const group = await findMemberGroup(groupId, userId);
        if (!group) { reply({ ok: false, error: 'Group not found.' }); return; }
        if (isClosed() || !socket.connected) return;
        await socket.join(groupId);
        reply({ ok: true, groupId });
      } catch { reply({ ok: false, error: 'Unable to subscribe. Reconnect and retry.' }); }
    });
    socket.on('unsubscribe', (payload: unknown) => {
      const groupId = payload && typeof payload === 'object' ? (payload as { groupId?: unknown }).groupId : null;
      if (typeof groupId === 'string' && Types.ObjectId.isValid(groupId)) {
        Promise.resolve(socket.leave(groupId)).catch(() => { socket.disconnect(true); });
      }
    });
  });

  async function publishToMembers(groupId: string, event: string, payload: unknown, deleted = false, revokedUserId?: string) {
    if (isClosed()) return;
    const group = await GroupModel.findOne().setOptions({ sanitizeFilter: true })
      .where('_id').equals(new Types.ObjectId(groupId))
      .select('memberIds deletedAt').lean<{ memberIds: Types.ObjectId[]; deletedAt?: Date }>();
    if (!group || Boolean(group.deletedAt) !== deleted) return;
    const allowed = new Set(group.memberIds.map(id => id.toString()));
    const rooms = revokedUserId ? [groupId, `user:${revokedUserId}`] : [groupId];
    const roomSockets: SubscribedSocket[] = await namespace.in(rooms).fetchSockets();
    if (roomSockets.length === 0) return;
    const verified = await sessions.findForBroadcast(roomSockets.map(socket => String(socket.data.tokenHash)));
    if (isClosed()) return;
    const recipients: string[] = [];
    for (const socket of roomSockets) {
      // A deleted group or revoked membership must not leak later events to a stale socket.
      const isMember = allowed.has(String(socket.data.userId));
      // Former members receive only their own access invalidation, never group data.
      if (!isMember && socket.data.userId !== revokedUserId) { socket.leave(groupId); continue; }
      const saved = verified.get(String(socket.data.tokenHash));
      if (!saved || saved.userId !== socket.data.userId || !(saved.expiresAt.getTime() > Date.now())) {
        socket.disconnect(true);
        continue;
      }
      recipients.push(socket.id);
      if (deleted || !isMember) socket.leave(groupId);
    }
    // Target only verified sockets. The adapter encodes the receipt once for the whole list.
    if (recipients.length > 0) namespace.to(recipients).emit(event, payload);
  }
  function deliveryFailed() { /* The next REST snapshot includes the committed write. */ }
  const publish = (update: SplitSessionUpdate) => {
    publishToMembers(update.event.groupId, 'onGroupUpdated', update).catch(deliveryFailed);
  };
  const publishMembership = (change: GroupMembershipChange) => {
    publishToMembers(change.groupId, 'onGroupMembershipChanged', { groupId: change.groupId, type: change.type },
      change.type === 'deleted', change.affectedUserId).catch(deliveryFailed);
  };
  const deliverGroupChange = (change: GroupChange) => publishToMembers(change.groupId, 'onGroupChanged', change);
  const publishGroup = (change: GroupChange) => { deliverGroupChange(change).catch(deliveryFailed); };
  groupMembershipEvents.on('groupChanged', publishGroup);
  splitSessionEvents.on('onGroupUpdated', publish);
  groupMembershipEvents.on('changed', publishMembership);
  return { deliverGroupChange, close: () => {
    if (isClosed()) return;
    closed = true;
    splitSessionEvents.off('onGroupUpdated', publish);
    groupMembershipEvents.off('changed', publishMembership);
    groupMembershipEvents.off('groupChanged', publishGroup);
    // Other namespaces can share the Engine.IO connection; close Dutch only.
    namespace.disconnectSockets(false);
  } };
}
