import request from 'supertest';
import { harness, type TestAccount } from './liveServerFixture';

export { harness, type TestAccount, trackClient, useLiveHarness } from './liveServerFixture';
export { clientFor, collect, connect, nextEvent, subscribe, subscribed, type SubscriptionResult } from './liveSockets';

export function createSplit(requestId = 'live-start-00000001'): request.Test {
  return request(harness.server).post(`/api/groups/${harness.groupId}/split-sessions`).set('Authorization', `Bearer ${harness.owner.token}`).send({
    reviewed: true, requestId, description: 'Dinner', amountCents: 1800, paidBy: harness.owner.id,
    units: [
      { unitId: 'burger-1', description: 'Burger', amountCents: 1200 },
      { unitId: 'fries-1', description: 'Fries', amountCents: 600 },
    ],
  });
}

export function claim(sessionId: string, account: TestAccount, unitId = 'burger-1'): request.Test {
  return request(harness.server).post(`/api/split-sessions/${sessionId}/claims`).set('Authorization', `Bearer ${account.token}`)
    .send({ unitId, action: 'claim' });
}

export function logout(account: TestAccount): request.Test {
  return request(harness.server).post('/api/auth/logout').set('Authorization', `Bearer ${account.token}`);
}

export function api(method: 'get' | 'post' | 'put' | 'delete', path: string, account?: TestAccount): request.Test {
  const agent = request(harness.server);
  const call = method === 'get'
    ? agent.get(path)
    : method === 'post'
    ? agent.post(path)
    : method === 'put'
    ? agent.put(path)
    : agent.delete(path);
  return account ? call.set('Authorization', `Bearer ${account.token}`) : call;
}
