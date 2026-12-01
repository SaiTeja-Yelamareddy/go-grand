import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import EventEmitter from 'node:events';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Browsers, DisconnectReason } from 'baileys';
import { createSupabaseWhatsAppStore } from './whatsapp/supabase-storage.js';
import { usePersistentAuthState } from './whatsapp/auth-store.js';
import { storeSentMessage, getSentMessage } from './whatsapp/message-store.js';
import { createExternalRetryCache } from './whatsapp/retry-cache.js';
import { WhatsAppSession, createSessionManager } from './whatsapp/whatsapp.js';
import { registerWhatsAppRoutes } from './whatsapp/routes.js';
import { extractPhoneNumberFromJid, normalizePhone, parseMediaAttachment } from './whatsapp/utils.js';
import { getTenancyConfig, getWebhookConfig } from './whatsapp/config.js';
import { createWebhookHandler } from './whatsapp/webhook.js';
import { computeRequestHash, beginIdempotentRequest, completeIdempotentRequest } from './whatsapp/idempotency.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('===============================================================');
console.log('🧪 EXPRESSJS-BAILEYS REPLACEMENT BACKEND FULL TEST SUITE');
console.log('===============================================================');

function createSupabaseDouble({ missingDedicatedTable = true } = {}) {
  const appSettings = new Map([
    ['jobs_meta', { keep: true }],
    ['owner_credentials', { login_id: 'admin', password_hash: 'kept' }],
    ['wa_auth:other-session:creds', { me: { id: 'other@s.whatsapp.net' } }],
  ]);
  const authRows = new Map();

  return {
    _appSettings: appSettings,
    _authRows: authRows,
    from(table) {
      let op = 'select';
      const eqFilters = [];
      let inFilter = null;
      let likeFilter = null;
      let gteVal = null;
      let ltVal = null;

      const builder = {
        select() {
          op = 'select';
          return builder;
        },
        limit() {
          if (table === 'whatsapp_auth_state' && missingDedicatedTable) {
            return Promise.resolve({
              data: null,
              error: { code: 'PGRST205', message: "Could not find the table 'public.whatsapp_auth_state'" },
            });
          }
          return Promise.resolve({ data: [], error: null });
        },
        eq(col, val) {
          eqFilters.push([col, val]);
          return builder;
        },
        in(col, vals) {
          inFilter = [col, vals];
          return builder;
        },
        like(col, pat) {
          likeFilter = [col, pat];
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
        maybeSingle() {
          if (table === 'app_settings') {
            const key = eqFilters.find(([c]) => c === 'key')?.[1];
            const val = key && appSettings.has(key) ? { value: JSON.parse(JSON.stringify(appSettings.get(key))) } : null;
            return Promise.resolve({ data: val, error: null });
          }
          const sid = eqFilters.find(([c]) => c === 'session_id')?.[1];
          const kid = eqFilters.find(([c]) => c === 'key_id')?.[1];
          const row = authRows.get(`${sid}::${kid}`) || null;
          return Promise.resolve({ data: row ? JSON.parse(JSON.stringify(row)) : null, error: null });
        },
        upsert(payload) {
          const rows = Array.isArray(payload) ? payload : [payload];
          if (table === 'app_settings') {
            for (const r of rows) appSettings.set(r.key, JSON.parse(JSON.stringify(r.value)));
          } else {
            for (const r of rows) authRows.set(`${r.session_id}::${r.key_id}`, JSON.parse(JSON.stringify(r)));
          }
          return Promise.resolve({ data: rows, error: null });
        },
        delete() {
          op = 'delete';
          return builder;
        },
        then(resolve, reject) {
          if (op === 'delete') {
            if (table === 'app_settings') {
              if (inFilter) {
                for (const k of inFilter[1]) appSettings.delete(k);
              } else if (gteVal !== null && ltVal !== null) {
                for (const k of Array.from(appSettings.keys())) {
                  if (k >= gteVal && k < ltVal) appSettings.delete(k);
                }
              }
            }
            return Promise.resolve({ data: null, error: null }).then(resolve, reject);
          }
          if (table === 'app_settings') {
            let matched = [];
            if (likeFilter) {
              const prefix = likeFilter[1].replace(/%$/, '');
              matched = Array.from(appSettings.entries())
                .filter(([k]) => k.startsWith(prefix))
                .map(([k, v]) => ({ key: k, value: JSON.parse(JSON.stringify(v)) }));
            }
            return Promise.resolve({ data: matched, error: null, count: matched.length }).then(resolve, reject);
          }
          return Promise.resolve({ data: [], error: null, count: 0 }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}

function createFakeBaileysSocketFactory() {
  const createdSockets = [];

  const factory = (opts) => {
    const ev = new EventEmitter();
    const sentPayloads = [];
    const sock = {
      _opts: opts,
      ev,
      ws: { removeAllListeners() {} },
      user: null,
      sentPayloads,
      ended: false,
      loggedOut: false,
      onWhatsApp: async (jid) => [{ exists: true, jid }],
      sendMessage: async (jid, content) => {
        const msgId = `3EB0_SENT_${sentPayloads.length + 1}`;
        const protoMsg = content.text
          ? { extendedTextMessage: { text: content.text } }
          : content.document
          ? { documentMessage: { fileName: content.fileName || 'invoice.pdf', mimetype: content.mimetype, mediaKey: Buffer.from('0123456789abcdef0123456789abcdef') } }
          : { imageMessage: { caption: content.caption || '', mediaKey: Buffer.from('fedcba9876543210fedcba9876543210') } };
        sentPayloads.push({ jid, content, msgId });
        return { key: { id: msgId, remoteJid: jid, fromMe: true }, message: protoMsg };
      },
      end: () => {
        sock.ended = true;
      },
      logout: async () => {
        sock.loggedOut = true;
      },
    };
    createdSockets.push(sock);
    return sock;
  };

  return { factory, createdSockets };
}

async function invokeApp(app, { method = 'GET', path: reqPath, headers = {}, body = undefined }) {
  return new Promise((resolve, reject) => {
    const req = new http.IncomingMessage(new PassThrough());
    req.method = method;
    req.url = reqPath;
    req.headers = {};
    for (const [k, v] of Object.entries(headers)) req.headers[k.toLowerCase()] = v;
    const rawBody = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    if (rawBody !== null) {
      if (!req.headers['content-type']) req.headers['content-type'] = 'application/json';
      if (!req.headers['content-length']) req.headers['content-length'] = String(Buffer.byteLength(rawBody, 'utf8'));
    }
    const res = new http.ServerResponse(req);
    const chunks = [];
    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    res.write = (chunk, ...rest) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return originalWrite(chunk, ...rest);
    };
    res.end = (chunk, ...rest) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {}
      resolve({ status: res.statusCode, text, json, headers: res.getHeaders() });
      return originalEnd(chunk, ...rest);
    };
    app.handle(req, res, reject);
    process.nextTick(() => {
      if (rawBody !== null) req.push(rawBody);
      req.push(null);
    });
  });
}

async function runTests() {
  // 1. Old Baileys 6.7.24 implementation removed
  assert.equal(fs.existsSync(path.join(__dirname, 'applyBaileysPatches.js')), false, 'Old Baileys patch script must be removed');
  assert.equal(fs.existsSync(path.join(__dirname, 'supabaseAuth.js')), false, 'Old supabaseAuth.js must be removed');
  console.log('  ✅ Test 1 Passed: Obsolete Baileys 6.7.24 files removed.');

  // 2. Credential + Signal + Pre-key + Sender-key + app_settings fallback persistence & restart restoration
  const db = createSupabaseDouble({ missingDedicatedTable: true });
  const store1 = createSupabaseWhatsAppStore(db);
  const auth1 = await usePersistentAuthState(store1, 'go-grand-session');
  auth1.state.creds.me = { id: '919876543210:15@s.whatsapp.net', lid: '22128225194116:15@lid', name: 'Go Grand' };
  auth1.state.creds.registered = true;
  await auth1.saveCreds();
  await auth1.state.keys.set({
    session: { '919111222333.0': { ratchet: Buffer.from('ratchet-bytes') } },
    'pre-key': {
      '10': { keyPair: { public: Buffer.from('pub10'), private: Buffer.from('priv10') } },
      '11': { keyPair: { public: Buffer.from('pub11'), private: Buffer.from('priv11') } },
    },
    'sender-key': { '120363000@g.us::919876543210.0': Buffer.from('sender-key-json') },
    'lid-mapping': { '22128225194116': '919876543210' },
  });
  await auth1.state.keys.set({ 'pre-key': { '10': null } });
  assert.equal(db._appSettings.has('wa_auth:go-grand-session:pre-key-10'), false);
  assert.equal(db._appSettings.has('wa_auth:go-grand-session:pre-key-11'), true);

  // Restart with clean store
  const store2 = createSupabaseWhatsAppStore(db);
  const auth2 = await usePersistentAuthState(store2, 'go-grand-session');
  assert.equal(auth2.hasValidCreds, true);
  assert.equal(extractPhoneNumberFromJid(auth2.state.creds.me.id), '919876543210');
  const loadedPre = await auth2.state.keys.get('pre-key', ['11']);
  assert.ok(Buffer.isBuffer(loadedPre['11'].keyPair.public));
  const loadedSenderKey = await auth2.state.keys.get('sender-key', ['120363000@g.us::919876543210.0']);
  assert.equal(Buffer.from(loadedSenderKey['120363000@g.us::919876543210.0']).toString(), 'sender-key-json');
  const loadedLid = await auth2.state.keys.get('lid-mapping', ['22128225194116']);
  assert.equal(loadedLid['22128225194116'], '919876543210');
  console.log('  ✅ Test 2 Passed: Creds, Signal sessions, pre-keys, sender-keys & LID mappings persist via app_settings fallback.');

  // 3. Concurrent database writes remain serialized and consistent
  await Promise.all([
    auth2.saveCreds(),
    auth2.state.keys.set({ session: { 'concurrent-a': { v: 1 } } }),
    auth2.state.keys.set({ session: { 'concurrent-b': { v: 2 } } }),
  ]);
  const concRes = await auth2.state.keys.get('session', ['concurrent-a', 'concurrent-b']);
  assert.equal(concRes['concurrent-a'].v, 1);
  assert.equal(concRes['concurrent-b'].v, 2);
  console.log('  ✅ Test 3 Passed: Concurrent DB writes serialize without data loss.');

  // 4. Decision A & B: getMessage retrieval + missing -> undefined + external RetryCounterCache across restart
  const origMediaKey = Buffer.from('0123456789abcdef0123456789abcdef');
  await storeSentMessage(store2, 'go-grand-session', 'MSG_RECOVER_1', {
    imageMessage: { caption: 'QR', mediaKey: origMediaKey },
  });
  const store3 = createSupabaseWhatsAppStore(db);
  await store3.hydrateSession('go-grand-session');
  const recovered = await getSentMessage(store3, 'go-grand-session', 'MSG_RECOVER_1');
  assert.ok(Buffer.isBuffer(recovered.imageMessage.mediaKey));
  assert.ok(recovered.imageMessage.mediaKey.equals(origMediaKey), 'Recovered mediaKey bytes must match original exactly');
  assert.equal(await getSentMessage(store3, 'go-grand-session', 'MISSING_ID'), undefined);

  const retryCache1 = createExternalRetryCache(store2, 'go-grand-session');
  retryCache1.set('MSG_RECOVER_1:919876543210@s.whatsapp.net', 2);
  await store2.persistRetryMap('go-grand-session');
  const store4 = createSupabaseWhatsAppStore(db);
  await store4.hydrateSession('go-grand-session');
  const retryCache2 = createExternalRetryCache(store4, 'go-grand-session');
  assert.equal(retryCache2.get('MSG_RECOVER_1:919876543210@s.whatsapp.net'), 2);
  console.log('  ✅ Test 4 Passed: getMessage & external RetryCounterCache survive server restart.');

  // 5. WhatsAppSession: QR generation, real phone detection, browser identity, concurrent connect guard, incoming dedupe, 515 & reconnect & logout
  const { factory, createdSockets } = createFakeBaileysSocketFactory();
  const session = new WhatsAppSession('go-grand-session', {
    store: store4,
    makeSocketImpl: factory,
    fetchVersionImpl: async () => ({ version: [2, 3000, 1033893291] }),
  });

  // Concurrent connect() calls produce strictly ONE socket
  await Promise.all([session.connect(false), session.connect(false), session.connect(false)]);
  assert.equal(createdSockets.length, 1);
  assert.deepEqual(createdSockets[0]._opts.browser, Browsers.ubuntu('Chrome'));

  // Simulate QR -> Scan Pairing -> 515 mandatory restart -> Connected with real phone
  const emittedQrEvents = [];
  const qrReadyPromise = new Promise((resolve) => session.once('qr', resolve));
  session.on('qr', (e) => emittedQrEvents.push(e));
  createdSockets[0].ev.emit('connection.update', { qr: 'mock-qr-payload-123' });
  await Promise.race([
    qrReadyPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('QR event timeout')), 2000)),
  ]);
  assert.equal(session.getStatus().status, 'qr_ready');
  assert.ok(emittedQrEvents[0]?.qrCode?.startsWith('data:image/png;base64,'));

  // Code 515 must immediately create socket #2 without waiting 5 seconds
  createdSockets[0].ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } },
  });
  for (let i = 0; i < 40 && createdSockets.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(createdSockets.length, 2, '515 restartRequired must trigger immediate reconnect');

  createdSockets[1].user = { id: '918008195435:42@s.whatsapp.net', name: 'Go Grand Live' };
  createdSockets[1].ev.emit('connection.update', { connection: 'open' });
  assert.equal(session.getStatus().connected, true);
  assert.equal(session.getConnectedPhoneNumber(), '918008195435');

  // Outgoing send stores proto for getMessage retry
  const sendRes = await session.sendTextMessage('919876543210', 'Car Ready');
  assert.ok(sendRes.messageId);
  const replayed = await createdSockets[1]._opts.getMessage({ id: sendRes.messageId });
  assert.equal(replayed.extendedTextMessage.text, 'Car Ready');

  // Incoming message receiving + duplicate prevention
  createdSockets[1].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: { id: 'INCOMING_1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: 'Need car wash price' },
      },
      {
        key: { id: 'INCOMING_1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: 'Need car wash price' },
      },
    ],
  });
  assert.equal(session.getRecentIncomingMessages().length, 1, 'Duplicate incoming message ID must be deduplicated');
  assert.equal(session.getRecentIncomingMessages()[0].textPreview, 'Need car wash price');

  // Logout deletes ONLY go-grand-session auth, preserves unrelated app_settings rows
  await session.logout();
  assert.equal(db._appSettings.has('owner_credentials'), true);
  assert.equal(db._appSettings.has('jobs_meta'), true);
  assert.equal(db._appSettings.has('wa_auth:other-session:creds'), true);
  await session.stop();
  console.log('  ✅ Test 5 Passed: QR, real phone detection, 515 restart, send/getMessage, incoming dedupe & safe logout verified.');

  // 6. Supervisor HTTP routes + Idempotency + Auth enforcement
  const tenancy = getTenancyConfig('go-grand-session');
  const webhookHandler = createWebhookHandler(store4, getWebhookConfig());
  const sessionMgr = createSessionManager({
    store: store4,
    webhookHandler,
    makeSocketImpl: factory,
    fetchVersionImpl: async () => ({ version: [2, 3000, 1033893291] }),
  });

  const app = express();
  app.use(express.json());
  const requireApiAuth = (req, res, next) => {
    if (req.headers.authorization !== 'Bearer valid-supervisor-token') {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    next();
  };
  registerWhatsAppRoutes(app, {
    tenancy,
    store: store4,
    sessionManager: sessionMgr,
    requireApiAuth,
    requireOwnerAuth: requireApiAuth,
    generateInvoicePDF: async () => Buffer.from('%PDF-1.4 mock'),
  });

  const healthRes = await invokeApp(app, { path: '/health' });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.json.sessionId, 'go-grand-session');

  const unauthStatus = await invokeApp(app, { path: '/api/whatsapp/status' });
  assert.equal(unauthStatus.status, 401);

  const connectRes = await invokeApp(app, {
    method: 'POST',
    path: '/api/whatsapp/connect',
    headers: { authorization: 'Bearer valid-supervisor-token' },
    body: { force: true },
  });
  assert.equal(connectRes.status, 200);
  const latestSock = createdSockets[createdSockets.length - 1];
  latestSock.user = { id: '919900112233:3@s.whatsapp.net', name: 'Supervisor' };
  latestSock.ev.emit('connection.update', { connection: 'open' });

  const statusRes = await invokeApp(app, {
    path: '/api/whatsapp/status',
    headers: { authorization: 'Bearer valid-supervisor-token' },
  });
  assert.equal(statusRes.json.connected, true);
  assert.equal(statusRes.json.user, '919900112233');

  const send1 = await invokeApp(app, {
    method: 'POST',
    path: '/api/whatsapp/send-invoice',
    headers: { authorization: 'Bearer valid-supervisor-token' },
    body: { phoneNumber: '9876543210', message: 'Invoice #101', idempotencyKey: 'bill_101' },
  });
  assert.equal(send1.status, 200);
  assert.equal(send1.json.status, 'sent');
  assert.equal(send1.json.recipient, '919876543210');

  const dupSend = await invokeApp(app, {
    method: 'POST',
    path: '/api/whatsapp/send-invoice',
    headers: { authorization: 'Bearer valid-supervisor-token' },
    body: { phoneNumber: '9876543210', message: 'Invoice #101', idempotencyKey: 'bill_101' },
  });
  assert.equal(dupSend.status, 200);
  assert.equal(dupSend.json.duplicate, true);

  const readyQrRes = await invokeApp(app, {
    method: 'POST',
    path: '/api/whatsapp/send-vehicle-ready-qr',
    headers: { authorization: 'Bearer valid-supervisor-token' },
    body: {
      phoneNumber: '9876543210',
      upiId: 'gogrand@upi',
      textMessage: 'Vehicle is ready!',
      job: { id: 'job1', vehicleNumber: 'AP09AB1234', price: '1000', discount: '100' },
      idempotencyKey: 'ready_qr_job1',
    },
  });
  assert.equal(readyQrRes.status, 200);
  assert.equal(readyQrRes.json.status, 'sent');

  const pdfRes = await invokeApp(app, {
    method: 'POST',
    path: '/api/whatsapp/send-invoice-pdf',
    headers: { authorization: 'Bearer valid-supervisor-token' },
    body: {
      phoneNumber: '9876543210',
      textMessage: 'Here is your invoice PDF.',
      job: { id: 'job1', vehicleNumber: 'AP09AB1234', price: '1000', discount: '100' },
      idempotencyKey: 'pdf_job1',
    },
  });
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.json.status, 'sent');

  assert.equal(normalizePhone('081234567890', '62'), '6281234567890');
  assert.equal(normalizePhone('9876543210', '91'), '919876543210');
  assert.equal(parseMediaAttachment('https://example.com/bill.pdf').kind, 'document');
  const h1 = computeRequestHash({ a: 1, b: 2 });
  assert.equal(h1, computeRequestHash({ b: 2, a: 1 }));
  assert.equal(beginIdempotentRequest(store4, 't', 'k1', h1).action, 'proceed');
  completeIdempotentRequest(store4, 't', 'k1', '{"ok":true}', 'M1');
  assert.equal(beginIdempotentRequest(store4, 't', 'k1', h1).action, 'replay');

  await sessionMgr.stopAllSessions();
  console.log('  ✅ Test 6 Passed: Supervisor routes, real phone readout, phone normalization & idempotency verified.');
  console.log('\n🎉 ALL EXPRESSJS-BAILEYS REPLACEMENT BACKEND TESTS PASSED! 🎉\n');
}

runTests().catch((err) => {
  console.error('❌ Replacement test failed:', err);
  process.exit(1);
});
