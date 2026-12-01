import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import { WhatsAppSession } from './whatsapp/whatsapp.js';

function createMemoryStore() {
  const authMap = new Map();
  const retryMap = new Map();
  return {
    getDiagnosticsSummary: () => ({ auth_table: 'memory-mock', entries: authMap.size }),
    async hydrateSession() {},
    getAuth(sessionId, key) {
      return authMap.get(`${sessionId}:${key}`) || null;
    },
    setAuth(sessionId, key, val) {
      authMap.set(`${sessionId}:${key}`, val);
    },
    deleteAuth(sessionId, key) {
      authMap.delete(`${sessionId}:${key}`);
    },
    async clearSessionAuth(sessionId) {
      for (const k of Array.from(authMap.keys())) {
        if (k.startsWith(`${sessionId}:`)) authMap.delete(k);
      }
    },
    async flushPendingWrites() {},
    async flushAll() {},
    async pruneExpiredMessages() {},
    getRetryMap() {
      return Object.fromEntries(retryMap.entries());
    },
    setRetryMap(_sessionId, mapObj) {
      retryMap.clear();
      for (const [k, v] of Object.entries(mapObj || {})) retryMap.set(k, v);
    },
    async persistRetryMap() {},
  };
}

function createMockSocketFactory(seenVersions) {
  const sockets = [];
  const makeSocketImpl = (config) => {
    seenVersions.push(config.version);
    const ev = new EventEmitter();
    const sock = {
      ev,
      user: { id: '919999999999:1@s.whatsapp.net' },
      end: () => {},
      sendPresenceUpdate: async () => {},
      sendMessage: async () => ({ key: { id: 'MOCK_1' } }),
    };
    sockets.push(sock);
    return sock;
  };
  return { makeSocketImpl, sockets };
}

console.log('===============================================================');
console.log('🧪 BAILEYS 7 WA WEB VERSION + 405 CACHE INVALIDATION TEST');
console.log('===============================================================');

const store = createMemoryStore();
const seenVersions = [];
const { makeSocketImpl, sockets } = createMockSocketFactory(seenVersions);

let waWebCalls = 0;
let baileysCalls = 0;
let mockWaWebResponse = { version: [2, 3000, 1043857760], isLatest: true };

const session = new WhatsAppSession('test-wa7-405', {
  store,
  makeSocketImpl,
  fetchWaWebVersionImpl: async () => {
    waWebCalls++;
    return mockWaWebResponse;
  },
});

// 1. Initial connect uses fetchLatestWaWebVersion and caches it
await session.connect();
assert.equal(waWebCalls, 1);
assert.equal(baileysCalls, 0);
assert.deepEqual(seenVersions[0], [2, 3000, 1043857760]);

// 2. Subsequent connect within 24h uses cached version without re-fetching
await session.connect(true);
assert.equal(waWebCalls, 1);

// 3. Simulated 405 close invalidates cachedVersion and increments consecutive405Count
mockWaWebResponse = { version: [2, 3000, 1056643362], isLatest: true };
sockets[1].ev.emit('connection.update', {
  connection: 'close',
  lastDisconnect: { error: { output: { statusCode: 405 }, message: 'Connection Failure' } },
});
await new Promise((r) => setTimeout(r, 20));
session._clearReconnectTimer();

assert.equal(session.cachedVersion, null);
assert.equal(session.lastVersionFetchTime, 0);
assert.equal(session.consecutive405Count, 1);

// 4. Next connect fetches the fresh WA Web version instead of reusing stale 1043857760
await session.connect(true);
assert.equal(waWebCalls, 2);
assert.deepEqual(seenVersions[2], [2, 3000, 1056643362]);

// 5. Connection open resets consecutive405Count
sockets[2].ev.emit('connection.update', { connection: 'open' });
await new Promise((r) => setTimeout(r, 10));
assert.equal(session.consecutive405Count, 0);

// 6. Fallback to fetchLatestBaileysVersion when WA Web fails, without crashing
const fallbackSession = new WhatsAppSession('test-wa7-fallback', {
  store,
  makeSocketImpl,
  fetchWaWebVersionImpl: async () => ({ version: [2, 3000, 1015901307], isLatest: false, error: new Error('network') }),
});
fallbackSession.fetchVersionImpl = async () => {
  baileysCalls++;
  return { version: [2, 3000, 1056643362], isLatest: true };
};
await fallbackSession.connect();
assert.equal(baileysCalls, 1);
assert.deepEqual(seenVersions[3], [2, 3000, 1056643362]);

await session.stop();
await fallbackSession.stop();

console.log('  ✅ Live WhatsAppSession test passed: WA Web version fetch, 24h cache, 405 invalidation, open reset & fallback verified.');
