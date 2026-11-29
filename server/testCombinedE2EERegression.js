import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import pino from 'pino';
import {
  Browsers,
  BufferJSON,
  Curve,
  DisconnectReason,
  generateSignalPubKey,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  proto,
} from 'baileys';
import { makeLibSignalRepository } from './node_modules/baileys/lib/Signal/libsignal.js';
import { addTransactionCapability } from './node_modules/baileys/lib/Utils/auth-utils.js';
import { GroupCipher } from './node_modules/baileys/lib/Signal/Group/group_cipher.js';
import { GroupSessionBuilder } from './node_modules/baileys/lib/Signal/Group/group-session-builder.js';
import { SenderKeyName } from './node_modules/baileys/lib/Signal/Group/sender-key-name.js';
import { SenderKeyRecord } from './node_modules/baileys/lib/Signal/Group/sender-key-record.js';
import { createSupabaseWhatsAppStore } from './whatsapp/supabase-storage.js';
import { usePersistentAuthState } from './whatsapp/auth-store.js';
import { storeSentMessage, getSentMessage } from './whatsapp/message-store.js';
import { createExternalRetryCache } from './whatsapp/retry-cache.js';
import { WhatsAppSession } from './whatsapp/whatsapp.js';

console.log('===============================================================');
console.log('🔬 COMBINED SIGNAL E2EE + RELIABILITY + RESTART REGRESSION SUITE');
console.log('===============================================================');

/**
 * Simulates PostgreSQL JSONB + PostgREST 1,000-row default page cap + order/range/eq/like/in/gte/lt
 * without touching any real database or production WhatsApp records.
 */
function createPostgresJsonbSimulator({ pageCap = 1000 } = {}) {
  const appSettings = new Map();

  const applyRangeAndCap = (rows, rangeSpec) => {
    if (rangeSpec) {
      return rows.slice(rangeSpec.from, rangeSpec.to + 1);
    }
    return rows.slice(0, pageCap);
  };

  return {
    _appSettings: appSettings,
    from(table) {
      if (table === 'whatsapp_auth_state') {
        return {
          select: () => ({
            limit: async () => ({
              data: null,
              error: { code: 'PGRST205', message: "Could not find the table 'public.whatsapp_auth_state'" },
            }),
          }),
        };
      }

      let op = 'select';
      const eqFilters = [];
      let likeFilter = null;
      let inFilter = null;
      let gteVal = null;
      let ltVal = null;
      let orderCol = null;
      let orderAsc = true;
      let rangeSpec = null;

      const builder = {
        select() {
          op = 'select';
          return builder;
        },
        limit() {
          return builder;
        },
        eq(col, val) {
          eqFilters.push([col, val]);
          return builder;
        },
        like(col, pat) {
          likeFilter = [col, pat];
          return builder;
        },
        in(col, vals) {
          inFilter = [col, vals];
          return builder;
        },
        gte(_col, val) {
          gteVal = val;
          return builder;
        },
        lt(_col, val) {
          ltVal = val;
          return builder;
        },
        order(col, opts = {}) {
          orderCol = col;
          orderAsc = opts.ascending !== false;
          return builder;
        },
        range(from, to) {
          rangeSpec = { from, to };
          return builder;
        },
        maybeSingle: async () => {
          const key = eqFilters.find(([c]) => c === 'key')?.[1];
          const val = key && appSettings.has(key) ? { value: JSON.parse(JSON.stringify(appSettings.get(key))) } : null;
          return { data: val, error: null };
        },
        upsert: async (payload) => {
          const rows = Array.isArray(payload) ? payload : [payload];
          for (const r of rows) {
            appSettings.set(r.key, JSON.parse(JSON.stringify(r.value)));
          }
          return { data: rows, error: null };
        },
        delete() {
          op = 'delete';
          return builder;
        },
        then(resolve, reject) {
          if (op === 'delete') {
            if (inFilter) {
              for (const k of inFilter[1]) appSettings.delete(k);
            } else if (gteVal !== null && ltVal !== null) {
              for (const k of Array.from(appSettings.keys())) {
                if (k >= gteVal && k < ltVal) appSettings.delete(k);
              }
            }
            return Promise.resolve({ data: null, error: null }).then(resolve, reject);
          }

          let rows = Array.from(appSettings.entries()).map(([key, value]) => ({
            key,
            value: JSON.parse(JSON.stringify(value)),
          }));
          if (likeFilter) {
            const prefix = likeFilter[1].replace(/%$/, '');
            rows = rows.filter((r) => r.key.startsWith(prefix));
          }
          if (orderCol === 'key') {
            rows.sort((a, b) => (orderAsc ? a.key.localeCompare(b.key) : b.key.localeCompare(a.key)));
          }
          const total = rows.length;
          rows = applyRangeAndCap(rows, rangeSpec);
          return Promise.resolve({ data: rows, error: null, count: total }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}

function createSilentLogger() {
  return pino({ level: 'silent' });
}

function createInMemorySignalStore(logger) {
  const creds = initAuthCreds();
  const mem = new Map();
  const rawKeys = {
    get: async (t, ids) => Object.fromEntries(ids.map((id) => [id, mem.get(`${t}-${id}`) ?? null])),
    set: async (data) => {
      for (const t in data) {
        for (const id in data[t]) {
          if (data[t][id] == null) mem.delete(`${t}-${id}`);
          else mem.set(`${t}-${id}`, data[t][id]);
        }
      }
    },
  };
  const txKeys = addTransactionCapability(makeCacheableSignalKeyStore(rawKeys, logger), logger, {
    maxCommitRetries: 3,
    delayBetweenTriesMs: 5,
  });
  return { creds, keys: txKeys };
}

async function run() {
  const logger = createSilentLogger();
  const db = createPostgresJsonbSimulator({ pageCap: 1000 });
  const sessionId = 'test-e2ee-session';

  // -------------------------------------------------------------------------
  // 1. All Baileys v7 Signal key types + real libsignal E2EE + LID roundtrip
  // -------------------------------------------------------------------------
  const store1 = createSupabaseWhatsAppStore(db);
  const auth1 = await usePersistentAuthState(store1, sessionId);
  auth1.state.creds.me = { id: '917989866451:1@s.whatsapp.net', lid: '111222333444:1@lid', name: 'Go Grand' };
  auth1.state.creds.registered = true;
  auth1.state.creds.routingInfo = Buffer.from('edge-routing-bytes');
  await auth1.saveCreds();

  const keys1 = addTransactionCapability(makeCacheableSignalKeyStore(auth1.state.keys, logger), logger, {
    maxCommitRetries: 3,
    delayBetweenTriesMs: 5,
  });
  const aliceRepo = makeLibSignalRepository({ creds: auth1.state.creds, keys: keys1 }, logger, async () => []);

  // Peer (Bob) setup with pre-key + signedPreKey
  const bob = createInMemorySignalStore(logger);
  const bobRepo = makeLibSignalRepository({ creds: bob.creds, keys: bob.keys }, logger, async () => []);
  const bobPreKey = Curve.generateKeyPair();
  await bob.keys.set({ 'pre-key': { '42': bobPreKey } });

  // Alice establishes PN <-> LID mapping and Signal session to Bob's LID
  await aliceRepo.lidMapping.storeLIDPNMappings([{ lid: '999888777666@lid', pn: '919876543210@s.whatsapp.net' }]);
  await aliceRepo.injectE2ESession({
    jid: '999888777666@lid',
    session: {
      registrationId: bob.creds.registrationId,
      identityKey: generateSignalPubKey(bob.creds.signedIdentityKey.public),
      signedPreKey: {
        keyId: bob.creds.signedPreKey.keyId,
        publicKey: generateSignalPubKey(bob.creds.signedPreKey.keyPair.public),
        signature: bob.creds.signedPreKey.signature,
      },
      preKey: { keyId: 42, publicKey: generateSignalPubKey(bobPreKey.public) },
    },
  });

  // Encrypt outgoing -> Bob decrypts
  const outCipher = await aliceRepo.encryptMessage({
    jid: '919876543210@s.whatsapp.net',
    data: Buffer.from('Vehicle AP09AB1234 ready for pickup'),
  });
  const bobDec = await bobRepo.decryptMessage({
    jid: '917989866451:1@s.whatsapp.net',
    type: outCipher.type,
    ciphertext: outCipher.ciphertext,
  });
  assert.equal(Buffer.from(bobDec).toString('utf8'), 'Vehicle AP09AB1234 ready for pickup');

  // Bob stores Alice's LID mapping, migrates Alice PN->LID session, and replies to Alice's LID
  await bobRepo.lidMapping.storeLIDPNMappings([{ lid: '111222333444:1@lid', pn: '917989866451:1@s.whatsapp.net' }]);
  await bob.keys.set({ 'device-list': { '917989866451': ['1'] } });
  await bobRepo.migrateSession('917989866451:1@s.whatsapp.net', '111222333444:1@lid');
  const bobReply = await bobRepo.encryptMessage({
    jid: '111222333444:1@lid',
    data: Buffer.from('Customer confirmed pickup at 6 PM'),
  });

  // Group sender key creation, distribution to Bob & encryption before restart
  const groupJid = '120363000001@g.us';
  const groupEnc = await aliceRepo.encryptGroupMessage({
    group: groupJid,
    meId: '111222333444:1@lid',
    data: Buffer.from('Group update 1'),
  });
  await bobRepo.processSenderKeyDistributionMessage({
    item: { groupId: groupJid, axolotlSenderKeyDistributionMessage: groupEnc.senderKeyDistributionMessage },
    authorJid: '111222333444:1@lid',
  });
  const bobGroupDec1 = await bobRepo.decryptGroupMessage({
    group: groupJid,
    authorJid: '111222333444:1@lid',
    msg: groupEnc.ciphertext,
  });
  assert.equal(Buffer.from(bobGroupDec1).toString('utf8'), 'Group update 1');

  // Additional Baileys v7 key types (app-state-sync-key, app-state-sync-version, device-list, tctoken, sender-key-memory, pre-key, identity-key)
  const syncKeyBytes = Buffer.alloc(32, 0xab);
  const appStateSyncKey = proto.Message.AppStateSyncKeyData.create({
    keyData: syncKeyBytes,
    fingerprint: { rawId: 12, currentIndex: 1 },
    timestamp: 1730000000,
  });
  const ltHashBytes = Buffer.alloc(16, 0xcd);
  const valueMacBytes = new Uint8Array(32).fill(0xef);
  const tcTokenBytes = Buffer.from('privacy-token-bytes');
  const preKeyPair = Curve.generateKeyPair();

  await keys1.set({
    'pre-key': { '99': preKeyPair },
    'app-state-sync-key': { sync_key_1: appStateSyncKey },
    'app-state-sync-version': {
      regular_high: { version: 7, hash: ltHashBytes, indexValueMap: { idxA: { valueMac: valueMacBytes } } },
    },
    'device-list': { '919876543210': ['0', '2'] },
    tctoken: { '999888777666@lid': { token: tcTokenBytes, timestamp: '1730000100', senderTimestamp: 1730000100 } },
    'sender-key-memory': { [groupJid]: { '999888777666@lid': true } },
    'identity-key': { '999888777666_1.0': generateSignalPubKey(bob.creds.signedIdentityKey.public) },
  });

  // Also test > 1,000 rows pagination (store 1,050 extra pre-keys to cross PostgREST 1,000-row cap)
  const bulkPreKeys = {};
  for (let i = 1000; i < 2050; i += 1) {
    bulkPreKeys[String(i)] = { public: Buffer.from(`pub-${i}`), private: Buffer.from(`priv-${i}`) };
  }
  await keys1.set({ 'pre-key': bulkPreKeys });

  // Store sent media message (Buffer mediaKey + fileSha256) and increment retry counter before restart
  const mediaKeyBuf = Buffer.from('0123456789abcdef0123456789abcdef');
  const shaBuf = Buffer.from('fedcba9876543210fedcba9876543210');
  await storeSentMessage(store1, sessionId, 'MSG_MEDIA_RETRY', {
    documentMessage: {
      fileName: 'Invoice_AP09.pdf',
      mimetype: 'application/pdf',
      mediaKey: mediaKeyBuf,
      fileSha256: shaBuf,
    },
  });
  const retryCache1 = createExternalRetryCache(store1, sessionId, 5);
  retryCache1.set('MSG_MEDIA_RETRY:999888777666@lid', 1);
  await store1.persistRetryMap(sessionId);

  // -------------------------------------------------------------------------
  // 2. Simulate full backend restart -> hydrate via production startup path
  // -------------------------------------------------------------------------
  const store2 = createSupabaseWhatsAppStore(db);
  const auth2 = await usePersistentAuthState(store2, sessionId);
  assert.equal(auth2.hasValidCreds, true);
  assert.ok(Buffer.isBuffer(auth2.state.creds.routingInfo));
  assert.ok(auth2.state.creds.routingInfo.equals(Buffer.from('edge-routing-bytes')));

  // Verify pagination restored pre-key 2049 (>1000 rows!) without hitting DB again
  const tailPreKey = await auth2.state.keys.get('pre-key', ['99', '2049']);
  assert.ok(Buffer.from(tailPreKey['99'].public).equals(Buffer.from(preKeyPair.public)));
  assert.ok(Buffer.from(tailPreKey['2049'].private).equals(Buffer.from('priv-2049')));

  // Verify ALL key types survived JSONB round-trip intact
  const restoredAppKey = await auth2.state.keys.get('app-state-sync-key', ['sync_key_1']);
  assert.ok(Buffer.from(restoredAppKey.sync_key_1.keyData).equals(syncKeyBytes));
  const restoredVersion = await auth2.state.keys.get('app-state-sync-version', ['regular_high']);
  assert.equal(restoredVersion.regular_high.version, 7);
  assert.ok(Buffer.from(restoredVersion.regular_high.hash).equals(ltHashBytes));
  assert.ok(Buffer.from(restoredVersion.regular_high.indexValueMap.idxA.valueMac).equals(Buffer.from(valueMacBytes)));
  const restoredDevices = await auth2.state.keys.get('device-list', ['919876543210']);
  assert.deepEqual(restoredDevices['919876543210'], ['0', '2']);
  const restoredTc = await auth2.state.keys.get('tctoken', ['999888777666@lid']);
  assert.ok(Buffer.isBuffer(restoredTc['999888777666@lid'].token));
  assert.ok(restoredTc['999888777666@lid'].token.equals(tcTokenBytes));

  // Verify Signal repository recreated from restored auth state resolves LID, PN, session, group sender-key & decrypts Bob's reply!
  const keys2 = addTransactionCapability(makeCacheableSignalKeyStore(auth2.state.keys, logger), logger, {
    maxCommitRetries: 3,
    delayBetweenTriesMs: 5,
  });
  const aliceRepo2 = makeLibSignalRepository({ creds: auth2.state.creds, keys: keys2 }, logger, async () => []);

  assert.equal(await aliceRepo2.lidMapping.getLIDForPN('919876543210@s.whatsapp.net'), '999888777666@lid');
  assert.equal(await aliceRepo2.lidMapping.getPNForLID('999888777666@lid'), '919876543210:0@s.whatsapp.net');
  assert.equal((await aliceRepo2.validateSession('919876543210@s.whatsapp.net')).exists, true);

  const decAfterRestart = await aliceRepo2.decryptMessage({
    jid: '999888777666@lid',
    type: bobReply.type,
    ciphertext: bobReply.ciphertext,
  });
  assert.equal(Buffer.from(decAfterRestart).toString('utf8'), 'Customer confirmed pickup at 6 PM');

  // Group sender-key persistence after restart: Alice encrypts #2 with restored sender-key, Bob decrypts!
  const groupEnc2 = await aliceRepo2.encryptGroupMessage({
    group: groupJid,
    meId: '111222333444:1@lid',
    data: Buffer.from('Group update 2 after restart'),
  });
  const bobGroupDec2 = await bobRepo.decryptGroupMessage({
    group: groupJid,
    authorJid: '111222333444:1@lid',
    msg: groupEnc2.ciphertext,
  });
  assert.equal(Buffer.from(bobGroupDec2).toString('utf8'), 'Group update 2 after restart');

  // Verify getMessage returns byte-exact Buffer fields after restart & hydrateSession (Decision A)
  const recoveredMsg = await getSentMessage(store2, sessionId, 'MSG_MEDIA_RETRY');
  assert.ok(Buffer.isBuffer(recoveredMsg.documentMessage.mediaKey));
  assert.ok(recoveredMsg.documentMessage.mediaKey.equals(mediaKeyBuf));
  assert.ok(recoveredMsg.documentMessage.fileSha256.equals(shaBuf));
  assert.equal(await getSentMessage(store2, sessionId, 'NON_EXISTENT'), undefined);

  // Verify external RetryCounterCache survives restart & keeps counting without reset (Decision B)
  const retryCache2 = createExternalRetryCache(store2, sessionId, 5);
  assert.equal(retryCache2.get('MSG_MEDIA_RETRY:999888777666@lid'), 1);
  retryCache2.set('MSG_MEDIA_RETRY:999888777666@lid', 2);
  await store2.persistRetryMap(sessionId);
  assert.equal(retryCache2.get('MSG_MEDIA_RETRY:999888777666@lid'), 2);
  console.log('  ✅ Combined Test 1 Passed: Full Signal keys (>1000 paginated), LID mappings, session decrypt, group sender-key & byte-exact getMessage roundtrip verified.');

  // -------------------------------------------------------------------------
  // 2. Decision C & D: Mocked timer 5-second backoff, immediate 515 & dedupe
  // -------------------------------------------------------------------------
  const createdSockets = [];
  const fakeFactory = (opts) => {
    const sock = {
      _opts: opts,
      ev: new EventEmitter(),
      ws: { removeAllListeners() {} },
      user: { id: '917989866451:1@s.whatsapp.net', name: 'Go Grand' },
      ended: false,
      sendMessage: async () => ({ key: { id: 'M_1' }, message: { conversation: 'ok' } }),
      onWhatsApp: async (j) => [{ exists: true, jid: j }],
      end() {
        sock.ended = true;
      },
    };
    createdSockets.push(sock);
    return sock;
  };

  const session = new WhatsAppSession(sessionId, {
    store: store2,
    makeSocketImpl: fakeFactory,
    fetchVersionImpl: async () => ({ version: [2, 3000, 1033893291] }),
    logger,
  });

  // Intercept setTimeout/clearTimeout cleanly to assert exact 5,000ms reconnect delay
  const realSetTimeout = global.setTimeout;
  const scheduled = [];
  global.setTimeout = (fn, ms, ...args) => {
    if (ms === 5000 || ms === 15000) {
      const handle = { fn, ms, cleared: false };
      scheduled.push(handle);
      return handle;
    }
    return realSetTimeout(fn, ms, ...args);
  };
  const realClearTimeout = global.clearTimeout;
  global.clearTimeout = (h) => {
    if (h && typeof h === 'object' && 'cleared' in h) {
      h.cleared = true;
      return;
    }
    return realClearTimeout(h);
  };

  try {
    await session.connect();
    assert.equal(createdSockets.length, 1);
    assert.deepEqual(createdSockets[0]._opts.browser, Browsers.ubuntu('Chrome'));
    // Ensure socket reuses persistent external RetryCounterCache instance
    assert.equal(createdSockets[0]._opts.msgRetryCounterCache.get('MSG_MEDIA_RETRY:999888777666@lid'), 2);
    // Verify getMessage hook wired into socket recovers original Buffer intact
    const viaSockGetMsg = await createdSockets[0]._opts.getMessage({ id: 'MSG_MEDIA_RETRY' });
    assert.ok(viaSockGetMsg.documentMessage.mediaKey.equals(mediaKeyBuf));

    // Normal disconnect (e.g. 428 / 500) must schedule EXACTLY 5000ms backoff and ignore duplicate closes while timer is armed
    createdSockets[0].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 500 } } },
    });
    createdSockets[0].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 500 } } },
    });
    await new Promise((r) => realSetTimeout(r, 20));
    assert.equal(scheduled.length, 1, 'Duplicate disconnect must not schedule duplicate 5s timers');
    assert.equal(scheduled[0].ms, 5000);
    assert.equal(createdSockets.length, 1, 'Must wait 5s before opening socket #2');

    // Trigger the 5s timer
    scheduled[0].fn();
    for (let i = 0; i < 30 && createdSockets.length < 2; i++) {
      await new Promise((r) => realSetTimeout(r, 15));
    }
    assert.equal(createdSockets.length, 2, '5s backoff timer must create socket #2');
    assert.equal(createdSockets[0].ended, false); // Already closed

    // Error 515 (restartRequired) must reconnect immediately without scheduling 5s timer
    createdSockets[1].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } },
    });
    for (let i = 0; i < 30 && createdSockets.length < 3; i++) {
      await new Promise((r) => realSetTimeout(r, 15));
    }
    assert.equal(createdSockets.length, 3, '515 restartRequired must reconnect immediately');
    assert.equal(scheduled.length, 1, '515 must NOT queue a 5s timer');

    // Retry counter survived all 3 socket recreations untouched
    assert.equal(createdSockets[2]._opts.msgRetryCounterCache.get('MSG_MEDIA_RETRY:999888777666@lid'), 2);
  } finally {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    await session.stop();
  }

  console.log('  ✅ Combined Test 2 Passed: Browsers.ubuntu("Chrome"), mocked 5s backoff, duplicate-close guard, immediate 515 restart & persistent getMessage/RetryCache verified.');
  console.log('\n🎉 ALL COMBINED E2EE + RELIABILITY REGRESSION TESTS PASSED! 🎉\n');
}

run().catch((err) => {
  console.error('❌ Combined E2EE regression suite failed:', err);
  process.exit(1);
});
