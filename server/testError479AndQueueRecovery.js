import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import EventEmitter from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { WebSocketClient } from './node_modules/baileys/lib/Socket/Client/websocket.js';
import makeWASocket, {
  Curve,
  generateSignalPubKey,
  initAuthCreds,
  KEY_BUNDLE_TYPE,
  makeCacheableSignalKeyStore,
  proto,
  signedKeyPair,
} from 'baileys';
import { decodeBinaryNode } from './node_modules/baileys/lib/WABinary/index.js';
import { makeLibSignalRepository } from './node_modules/baileys/lib/Signal/libsignal.js';
import { addTransactionCapability } from './node_modules/baileys/lib/Utils/auth-utils.js';
import { encodeBigEndian } from './node_modules/baileys/lib/Utils/generics.js';
import { makeOfflineNodeProcessor } from './node_modules/baileys/lib/Utils/offline-node-processor.js';
import { createSupabaseWhatsAppStore } from './whatsapp/supabase-storage.js';
import { usePersistentAuthState } from './whatsapp/auth-store.js';
import { getSentMessage, storeSentMessage } from './whatsapp/message-store.js';
import { createExternalRetryCache } from './whatsapp/retry-cache.js';
import { beginIdempotentRequest, computeRequestHash } from './whatsapp/idempotency.js';
import { WhatsAppSession } from './whatsapp/whatsapp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('===============================================================');
console.log('🛠️  ERROR 479, MULTI-DEVICE E2EE & QUEUE RECOVERY SUITE');
console.log('===============================================================');

function createSupabaseSim({ failNextMsgUpsert = false } = {}) {
  const appSettings = new Map();
  let shouldFailMsg = failNextMsgUpsert;

  return {
    _appSettings: appSettings,
    setFailNextMsgUpsert(v) {
      shouldFailMsg = v;
    },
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
      let rangeSpec = null;

      const builder = {
        select() {
          op = 'select';
          return builder;
        },
        limit() {
          return builder;
        },
        eq(c, v) {
          eqFilters.push([c, v]);
          return builder;
        },
        like(c, p) {
          likeFilter = [c, p];
          return builder;
        },
        in(c, v) {
          inFilter = [c, v];
          return builder;
        },
        gte(_c, v) {
          gteVal = v;
          return builder;
        },
        lt(_c, v) {
          ltVal = v;
          return builder;
        },
        order() {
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
            if (shouldFailMsg && typeof r.key === 'string' && r.key.startsWith('wa_v7_msg:')) {
              return { error: { message: 'Injected transient DB failure' } };
            }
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
            if (inFilter) for (const k of inFilter[1]) appSettings.delete(k);
            else if (gteVal !== null && ltVal !== null) {
              for (const k of Array.from(appSettings.keys())) if (k >= gteVal && k < ltVal) appSettings.delete(k);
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
          const total = rows.length;
          if (rangeSpec) rows = rows.slice(rangeSpec.from, rangeSpec.to + 1);
          return Promise.resolve({ data: rows, error: null, count: total }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}

function createSilentMemRepo(logger) {
  const creds = initAuthCreds();
  const mem = new Map();
  const keys = addTransactionCapability(
    makeCacheableSignalKeyStore(
      {
        get: async (t, ids) => Object.fromEntries(ids.map((id) => [id, mem.get(`${t}-${id}`) ?? null])),
        set: async (d) => {
          for (const t in d) {
            for (const id in d[t]) {
              if (d[t][id] == null) mem.delete(`${t}-${id}`);
              else mem.set(`${t}-${id}`, d[t][id]);
            }
          }
        },
      },
      logger
    ),
    logger,
    { maxCommitRetries: 2, delayBetweenTriesMs: 5 }
  );
  const repo = makeLibSignalRepository({ creds, keys }, logger, async () => []);
  return { creds, keys, repo };
}

function decodeNoiseFramesFromWire(buf) {
  const frames = [];
  let offset = 0;
  // First wire message starts with 4-byte NOISE_WA_HEADER ('W','A',6,3)
  if (buf.length >= 4 && buf[0] === 87 && buf[1] === 65) {
    offset = 4;
  }
  while (offset + 3 <= buf.length) {
    const len = (buf[offset] << 16) | (buf[offset + 1] << 8) | buf[offset + 2];
    offset += 3;
    if (offset + len > buf.length) break;
    frames.push(buf.subarray(offset, offset + len));
    offset += len;
  }
  return frames;
}

async function run() {
  const logger = pino({ level: 'silent' });

  // -------------------------------------------------------------------------
  // TEST 1: Error 479 reproduction & resolution on real Baileys retry stanza
  // -------------------------------------------------------------------------
  const db = createSupabaseSim();
  const sessionId = 'test-479-session';
  const store1 = createSupabaseWhatsAppStore(db);
  const auth1 = await usePersistentAuthState(store1, sessionId);
  auth1.state.creds.me = { id: '917989866451:42@s.whatsapp.net', lid: '22128225194116:42@lid', name: 'Go Grand' };
  auth1.state.creds.account = {
    details: Buffer.from('details'),
    accountSignatureKey: Buffer.alloc(32, 1),
    accountSignature: Buffer.alloc(64, 2),
    deviceSignature: Buffer.alloc(64, 3),
  };
  auth1.state.creds.registered = true;
  await auth1.saveCreds();

  const origMsgId = '3EB00A957D06CC4FF83968';
  await storeSentMessage(store1, sessionId, origMsgId, {
    extendedTextMessage: { text: 'Invoice #479 Ready' },
  });

  // Companion device (:6@lid) and external peer device (:6@lid) key bundles
  const companion6 = createSilentMemRepo(logger);
  const companionPreKey = Curve.generateKeyPair();
  await companion6.keys.set({ 'pre-key': { '17': companionPreKey } });

  const peer6 = createSilentMemRepo(logger);
  const peerPreKey = Curve.generateKeyPair();
  await peer6.keys.set({ 'pre-key': { '18': peerPreKey } });

  const wireStanzas = [];
  const origConnect = WebSocketClient.prototype.connect;
  const origClose = WebSocketClient.prototype.close;
  WebSocketClient.prototype.connect = function () {
    this.socket = {
      readyState: 1, // WebSocket.OPEN
      setMaxListeners() {},
      on() {},
      send(data, cb) {
        const frames = decodeNoiseFramesFromWire(Buffer.from(data));
        for (const frame of frames) {
          Promise.resolve(decodeBinaryNode(frame))
            .then((node) => {
              if (node) wireStanzas.push(node);
            })
            .catch(() => {
              // Ignore non-binary protobuf frames
            });
        }
        cb?.();
        return true;
      },
      close() {
        this.readyState = 3;
      },
    };
  };
  WebSocketClient.prototype.close = async function () {
    if (this.socket) this.socket.readyState = 3;
    this.socket = null;
  };

  const retryCache = createExternalRetryCache(store1, sessionId, 5);
  const sock = makeWASocket({
    waWebSocketUrl: 'wss://localhost/ws/chat',
    version: [2, 3000, 1035194821],
    auth: {
      creds: auth1.state.creds,
      keys: makeCacheableSignalKeyStore(auth1.state.keys, logger),
    },
    logger,
    msgRetryCounterCache: retryCache,
    getMessage: async (key) => (key?.id ? getSentMessage(store1, sessionId, key.id) : undefined),
  });

  try {
    assert.equal(sock.ws.isOpen, true, 'In-memory WS transport must open');

    // Trigger real Baileys CB:receipt retry from own companion device 22128225194116:6@lid
    sock.ws.emit('CB:receipt', {
      tag: 'receipt',
      attrs: {
        id: origMsgId,
        from: '22128225194116:6@lid',
        recipient: '919876543210@s.whatsapp.net',
        type: 'retry',
        t: String(Math.floor(Date.now() / 1000)),
      },
      content: [
        {
          tag: 'retry',
          attrs: { count: '1', id: origMsgId, t: '1730000000', v: '1' },
        },
        {
          tag: 'registration',
          attrs: {},
          content: encodeBigEndian(companion6.creds.registrationId, 4),
        },
        {
          tag: 'keys',
          attrs: {},
          content: [
            { tag: 'type', attrs: {}, content: KEY_BUNDLE_TYPE },
            { tag: 'identity', attrs: {}, content: companion6.creds.signedIdentityKey.public },
            {
              tag: 'skey',
              attrs: {},
              content: [
                { tag: 'id', attrs: {}, content: encodeBigEndian(companion6.creds.signedPreKey.keyId, 3) },
                { tag: 'value', attrs: {}, content: companion6.creds.signedPreKey.keyPair.public },
                { tag: 'signature', attrs: {}, content: companion6.creds.signedPreKey.signature },
              ],
            },
            {
              tag: 'key',
              attrs: {},
              content: [
                { tag: 'id', attrs: {}, content: encodeBigEndian(17, 3) },
                { tag: 'value', attrs: {}, content: companionPreKey.public },
              ],
            },
          ],
        },
      ],
    });

    let retryMsgStanza = null;
    for (let i = 0; i < 60; i++) {
      retryMsgStanza = wireStanzas.find(
        (s) => s?.tag === 'message' && s?.attrs?.id === origMsgId && s?.attrs?.to === '22128225194116:6@lid'
      );
      if (retryMsgStanza) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(retryMsgStanza, 'Baileys must transmit retry resend message stanza for 22128225194116:6@lid');
    assert.equal(
      retryMsgStanza.attrs.recipient,
      '919876543210@s.whatsapp.net',
      'Error 479 fix: DSM retry stanza to own @lid companion device MUST include recipient attribute'
    );
    assert.equal(retryMsgStanza.attrs.device_fanout, 'false');

    // Verify encrypted DSM payload actually decrypts on companion6!
    const encNode = retryMsgStanza.content.find((c) => c.tag === 'enc');
    assert.ok(encNode && encNode.attrs.count === '1');
    const decryptedDsmBytes = await companion6.repo.decryptMessage({
      jid: '22128225194116:42@lid',
      type: encNode.attrs.type,
      ciphertext: encNode.content,
    });
    const padLen = decryptedDsmBytes[decryptedDsmBytes.length - 1];
    const unpadded = decryptedDsmBytes.subarray(0, decryptedDsmBytes.length - padLen);
    const decodedProto = proto.Message.decode(unpadded);
    assert.equal(decodedProto.deviceSentMessage?.destinationJid, '919876543210@s.whatsapp.net');
    assert.equal(decodedProto.deviceSentMessage?.message?.extendedTextMessage?.text, 'Invoice #479 Ready');

    // Non-self peer :6@lid retry must target peer without `recipient` attribute
    await sock.signalRepository.injectE2ESession({
      jid: '555666777888:6@lid',
      session: {
        registrationId: peer6.creds.registrationId,
        identityKey: generateSignalPubKey(peer6.creds.signedIdentityKey.public),
        signedPreKey: {
          keyId: peer6.creds.signedPreKey.keyId,
          publicKey: generateSignalPubKey(peer6.creds.signedPreKey.keyPair.public),
          signature: peer6.creds.signedPreKey.signature,
        },
        preKey: { keyId: 18, publicKey: generateSignalPubKey(peerPreKey.public) },
      },
    });
    await sock.relayMessage(
      '555666777888@lid',
      { extendedTextMessage: { text: 'Peer retry text' } },
      { messageId: '3EB0_PEER_RETRY_1', participant: { jid: '555666777888:6@lid', count: 1 } }
    );
    let peerStanza = null;
    for (let i = 0; i < 40; i++) {
      peerStanza = wireStanzas.find(
        (s) => s?.tag === 'message' && s?.attrs?.id === '3EB0_PEER_RETRY_1' && s?.attrs?.to === '555666777888:6@lid'
      );
      if (peerStanza) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(peerStanza);
    assert.equal(peerStanza.attrs.recipient, undefined, 'External peer retry must NOT set recipient attr');
    console.log('  ✅ Test 1 Passed: Error 479 @lid companion retry stanza includes recipient & decrypts cleanly.');
  } finally {
    try {
      sock.end(new Error('test cleanup'));
    } catch {}
    WebSocketClient.prototype.connect = origConnect;
    WebSocketClient.prototype.close = origClose;
  }

  // -------------------------------------------------------------------------
  // TEST 2: applyBaileysFixes.js is idempotent across repeated npm installs
  // -------------------------------------------------------------------------
  const fixScript = path.join(__dirname, 'applyBaileysFixes.js');
  execFileSync(process.execPath, [fixScript], { stdio: 'pipe' });
  execFileSync(process.execPath, [fixScript], { stdio: 'pipe' });
  console.log('  ✅ Test 2 Passed: applyBaileysFixes.js executes idempotently.');

  // -------------------------------------------------------------------------
  // TEST 3: Multi-device encryption/decryption & closed-session rotation across restart
  // -------------------------------------------------------------------------
  const peerPrimary = createSilentMemRepo(logger);
  const peerLinked2 = createSilentMemRepo(logger);
  const pk0 = Curve.generateKeyPair();
  const pk2 = Curve.generateKeyPair();
  await peerPrimary.keys.set({ 'pre-key': { '31': pk0 } });
  await peerLinked2.keys.set({ 'pre-key': { '32': pk2 } });

  const storeRestart = createSupabaseWhatsAppStore(db);
  const authRestart = await usePersistentAuthState(storeRestart, sessionId);
  const repoA = makeLibSignalRepository(
    {
      creds: authRestart.state.creds,
      keys: addTransactionCapability(makeCacheableSignalKeyStore(authRestart.state.keys, logger), logger, {
        maxCommitRetries: 2,
        delayBetweenTriesMs: 5,
      }),
    },
    logger,
    async () => []
  );

  // Inject session for linked peer device :2@lid
  await repoA.injectE2ESession({
    jid: '999111222333:2@lid',
    session: {
      registrationId: peerLinked2.creds.registrationId,
      identityKey: generateSignalPubKey(peerLinked2.creds.signedIdentityKey.public),
      signedPreKey: {
        keyId: peerLinked2.creds.signedPreKey.keyId,
        publicKey: generateSignalPubKey(peerLinked2.creds.signedPreKey.keyPair.public),
        signature: peerLinked2.creds.signedPreKey.signature,
      },
      preKey: { keyId: 32, publicKey: generateSignalPubKey(pk2.public) },
    },
  });

  // Peer primary establishes session with Alice, exchanges a turn so pendingPreKey clears, then sends an out-of-order msg
  const alicePk400 = Curve.generateKeyPair();
  await authRestart.state.keys.set({ 'pre-key': { '400': alicePk400 } });
  await peerPrimary.repo.injectE2ESession({
    jid: '22128225194116:42@lid',
    session: {
      registrationId: authRestart.state.creds.registrationId,
      identityKey: generateSignalPubKey(authRestart.state.creds.signedIdentityKey.public),
      signedPreKey: {
        keyId: authRestart.state.creds.signedPreKey.keyId,
        publicKey: generateSignalPubKey(authRestart.state.creds.signedPreKey.keyPair.public),
        signature: authRestart.state.creds.signedPreKey.signature,
      },
      preKey: { keyId: 400, publicKey: generateSignalPubKey(alicePk400.public) },
    },
  });
  const ctInitial = await peerPrimary.repo.encryptMessage({
    jid: '22128225194116:42@lid',
    data: Buffer.from('Initial peer message'),
  });
  await repoA.decryptMessage({
    jid: '999111222333@lid',
    type: ctInitial.type,
    ciphertext: ctInitial.ciphertext,
  });
  const replyFromAlice = await repoA.encryptMessage({
    jid: '999111222333@lid',
    data: Buffer.from('Ack to clear pendingPreKey'),
  });
  await peerPrimary.repo.decryptMessage({
    jid: '22128225194116:42@lid',
    type: replyFromAlice.type,
    ciphertext: replyFromAlice.ciphertext,
  });

  // Simulate out-of-order ratchet message before session rotation ("closed session" backlog)
  const ctBeforeClose = await peerPrimary.repo.encryptMessage({
    jid: '22128225194116:42@lid',
    data: Buffer.from('Out-of-order message from previous session'),
  });
  // Same peer initiates a new PreKey session rotation with the same identity key (closes old SessionEntry in Alice)
  const freshPk = Curve.generateKeyPair();
  await authRestart.state.keys.set({ 'pre-key': { '401': freshPk } });
  await peerPrimary.repo.injectE2ESession({
    jid: '22128225194116:42@lid',
    session: {
      registrationId: authRestart.state.creds.registrationId,
      identityKey: generateSignalPubKey(authRestart.state.creds.signedIdentityKey.public),
      signedPreKey: {
        keyId: authRestart.state.creds.signedPreKey.keyId,
        publicKey: generateSignalPubKey(authRestart.state.creds.signedPreKey.keyPair.public),
        signature: authRestart.state.creds.signedPreKey.signature,
      },
      preKey: { keyId: 401, publicKey: generateSignalPubKey(freshPk.public) },
    },
  });
  const ctRotate = await peerPrimary.repo.encryptMessage({
    jid: '22128225194116:42@lid',
    data: Buffer.from('New session pkmsg'),
  });
  const decRotate = await repoA.decryptMessage({
    jid: '999111222333@lid',
    type: ctRotate.type,
    ciphertext: ctRotate.ciphertext,
  });
  assert.equal(Buffer.from(decRotate).toString('utf8'), 'New session pkmsg');

  // Out-of-order message still decrypts against closed session entry without failing!
  const decOldClosed = await repoA.decryptMessage({
    jid: '999111222333@lid',
    type: ctBeforeClose.type,
    ciphertext: ctBeforeClose.ciphertext,
  });
  assert.equal(Buffer.from(decOldClosed).toString('utf8'), 'Out-of-order message from previous session');

  // Restart backend and verify encryption to linked device :2@lid works cleanly
  const storeAfterRestart = createSupabaseWhatsAppStore(db);
  const authAfterRestart = await usePersistentAuthState(storeAfterRestart, sessionId);
  const repoAfterRestart = makeLibSignalRepository(
    {
      creds: authAfterRestart.state.creds,
      keys: addTransactionCapability(makeCacheableSignalKeyStore(authAfterRestart.state.keys, logger), logger, {
        maxCommitRetries: 2,
        delayBetweenTriesMs: 5,
      }),
    },
    logger,
    async () => []
  );
  const encToDev2 = await repoAfterRestart.encryptMessage({
    jid: '999111222333:2@lid',
    data: Buffer.from('Multi-device post-restart message'),
  });
  const decByDev2 = await peerLinked2.repo.decryptMessage({
    jid: '22128225194116:42@lid',
    type: encToDev2.type,
    ciphertext: encToDev2.ciphertext,
  });
  assert.equal(Buffer.from(decByDev2).toString('utf8'), 'Multi-device post-restart message');
  console.log('  ✅ Test 3 Passed: Closed-session backlog decrypt & multi-device E2EE persist across restart.');

  // -------------------------------------------------------------------------
  // TEST 4: Waiting / Queue / Post-send DB resilience / Stale idempotency recovery
  // -------------------------------------------------------------------------
  // 4a. _sendAndStore must NOT fail already-sent message if Supabase upsert fails transiently
  const failDb = createSupabaseSim({ failNextMsgUpsert: true });
  const failStore = createSupabaseWhatsAppStore(failDb);
  const session = new WhatsAppSession('queue-session', {
    store: failStore,
    makeSocketImpl: (opts) => ({
      _opts: opts,
      ev: new EventEmitter(),
      ws: { removeAllListeners() {} },
      user: { id: '917989866451:42@s.whatsapp.net' },
      onWhatsApp: async (j) => [{ exists: true, jid: j }],
      sendMessage: async (j, c) => ({ key: { id: '3EB0_DB_WARN_1', remoteJid: j }, message: { conversation: c.text } }),
      end() {},
    }),
    fetchVersionImpl: async () => ({ version: [2, 3000, 1035194821] }),
    logger,
  });
  await session.connect();
  session.sock.ev.emit('connection.update', { connection: 'open' });
  const sentRes = await session.sendTextMessage('919876543210', 'Paid Receipt');
  assert.equal(sentRes.messageId, '3EB0_DB_WARN_1');
  const recoveredInMem = await getSentMessage(failStore, 'queue-session', '3EB0_DB_WARN_1');
  assert.equal(recoveredInMem?.conversation, 'Paid Receipt');
  await session.stop();

  // 4b. Stale 'processing' idempotency row recovers cleanly on restart (no 5-min 409 deadlock)
  const h = computeRequestHash({ phone: '919876543210', message: 'Bill' });
  assert.equal(beginIdempotentRequest(failStore, 'queue-session', 'bill_crash_1', h).action, 'proceed');
  await failStore.persistIdemMap('queue-session');
  const rebootedStore = createSupabaseWhatsAppStore(failDb);
  await rebootedStore.hydrateSession('queue-session');
  assert.equal(
    beginIdempotentRequest(rebootedStore, 'queue-session', 'bill_crash_1', h).action,
    'proceed',
    'Stale processing row from crashed process must be cleared on startup hydration'
  );

  // 4c. offlineNodeProcessor continues processing remaining nodes even if one node throws
  const processed = [];
  const errors = [];
  const offlineProc = makeOfflineNodeProcessor(
    new Map([
      [
        'message',
        async (n) => {
          if (n.attrs.id === 'BAD_NODE') throw new Error('Simulated decrypt error');
          processed.push(n.attrs.id);
        },
      ],
    ]),
    {
      isWsOpen: () => true,
      onUnexpectedError: (err) => errors.push(err.message),
      yieldToEventLoop: () => new Promise((r) => setImmediate(r)),
    },
    2
  );
  offlineProc.enqueue('message', { attrs: { id: 'BAD_NODE' } });
  offlineProc.enqueue('message', { attrs: { id: 'GOOD_NODE_1' } });
  offlineProc.enqueue('message', { attrs: { id: 'GOOD_NODE_2' } });
  for (let i = 0; i < 30 && processed.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(processed, ['GOOD_NODE_1', 'GOOD_NODE_2']);
  assert.equal(errors.length, 1);

  console.log('  ✅ Test 4 Passed: Post-send store resilience, stale lock recovery & offline queue isolation verified.');
  console.log('\n🎉 ALL ERROR 479, MULTI-DEVICE E2EE & QUEUE RECOVERY TESTS PASSED! 🎉\n');
}

run().catch((err) => {
  console.error('❌ Error 479 / Queue recovery suite failed:', err);
  process.exit(1);
});
