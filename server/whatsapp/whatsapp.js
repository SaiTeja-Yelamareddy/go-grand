import EventEmitter from 'node:events';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
} from 'baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import { usePersistentAuthState } from './auth-store.js';
import { getSentMessage, pruneExpiredSentMessages, storeSentMessage } from './message-store.js';
import { createExternalRetryCache } from './retry-cache.js';
import { extractPhoneNumberFromJid } from './utils.js';
import { buildWebhookPayload } from './webhook.js';

const defaultLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'info' });
const RECONNECT_BACKOFF_MS = 5000;

function maskJidForSafeLog(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/\b(\d{2,4})\d{4,8}(\d{2,4})@/g, '$1****$2@');
}

/**
 * Primary WhatsAppSession controller faithfully derived from expressjs-baileys
 * (`src/whatsapp.ts`) on Baileys v7 (`baileys@7.0.0-rc13`) + permanent Supabase persistence.
 */
export class WhatsAppSession extends EventEmitter {
  constructor(id, { store, webhookHandler, makeSocketImpl, fetchVersionImpl, fetchWaWebVersionImpl, logger } = {}) {
    super();
    this.id = id;
    this.store = store;
    this.webhookHandler = webhookHandler || null;
    this.makeSocketImpl = makeSocketImpl || makeWASocket;
    this.customFetchVersionImpl = fetchVersionImpl || null;
    this.fetchVersionImpl = fetchVersionImpl || fetchLatestBaileysVersion;
    this.fetchWaWebVersionImpl = fetchWaWebVersionImpl || fetchLatestWaWebVersion;
    this.logger = logger || defaultLogger;

    this.sock = null;
    this.authHandle = null;
    this.status = 'disconnected';
    this.currentQR = null;
    this.currentQrDataUrl = null;
    this.stopped = false;
    this.connectPromise = null;
    this.reconnectTimer = null;
    this.credsFlushPromise = Promise.resolve();
    this.generation = 0;

    this.lastConnectedAt = null;
    this.lastDisconnectAt = null;
    this.lastDisconnectReason = null;
    this.lastDisconnectCode = null;
    this.reconnectAttempts = 0;
    this.consecutive405Count = 0;
    this.cachedVersion = null;
    this.lastVersionFetchTime = 0;
    this.recentIncomingMessages = [];
    this.recentOutgoingStatuses = new Map();
    this.seenMessageIds = new Set();

    // Decision B: External retry counter cache living OUTSIDE the socket & persisted to Supabase.
    this.msgRetryCounterCache = createExternalRetryCache(this.store, this.id, 5);
  }

  _clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _teardownSocket(targetSock) {
    if (!targetSock) return;
    try {
      targetSock.ev?.removeAllListeners?.();
      targetSock.ws?.removeAllListeners?.();
      targetSock.end?.(new Error('socket replaced'));
    } catch (err) {
      console.warn(`[${this.id}] Socket cleanup warning:`, err?.message || err);
    }
  }

  _emitStatus(extra = {}) {
    const phone = this.getConnectedPhoneNumber();
    const payload = {
      session: this.id,
      status: this.status,
      connected: this.status === 'connected',
      user: phone,
      qrCode: this.currentQrDataUrl,
      isConnecting: this.status === 'connecting',
      ...extra,
    };
    this.emit('status', payload);
    return payload;
  }

  getConnectedPhoneNumber() {
    if (this.status !== 'connected') return null;
    const rawJid = this.sock?.user?.id || this.authHandle?.state?.creds?.me?.id || null;
    return extractPhoneNumberFromJid(rawJid);
  }

  getStatus() {
    const phone = this.getConnectedPhoneNumber();
    if (this.status === 'connected' && (this.sock?.user || phone)) {
      return {
        session: this.id,
        status: 'connected',
        connected: true,
        user: phone,
        account: {
          id: this.sock?.user?.id || this.authHandle?.state?.creds?.me?.id || null,
          name: this.sock?.user?.name || null,
          phone,
        },
        qrCode: null,
        isConnecting: false,
      };
    }
    return {
      session: this.id,
      status: this.status,
      connected: false,
      user: null,
      qrCode: this.currentQrDataUrl,
      isConnecting: this.status === 'connecting',
    };
  }

  getDiagnostics() {
    return {
      whatsapp_connected: this.status === 'connected',
      whatsapp_authenticated: Boolean(this.authHandle?.hasValidCreds || this.getConnectedPhoneNumber()),
      has_persisted_creds: Boolean(this.authHandle?.hasValidCreds || this.authHandle?.state?.creds?.me?.id),
      last_connected_at: this.lastConnectedAt,
      last_disconnect_at: this.lastDisconnectAt,
      last_disconnect_reason: this.lastDisconnectReason,
      last_disconnect_code: this.lastDisconnectCode,
      reconnect_attempts: this.reconnectAttempts,
      connection_generation: this.generation,
      ...this.store.getDiagnosticsSummary(),
    };
  }

  getQR() {
    return this.currentQR;
  }

  getQRDataUrl() {
    return this.currentQrDataUrl;
  }

  getRecentIncomingMessages() {
    return [...this.recentIncomingMessages];
  }

  _invalidateCachedVersion() {
    this.cachedVersion = null;
    this.lastVersionFetchTime = 0;
  }

  async _resolveWhatsAppVersion() {
    const ONE_DAY = 24 * 60 * 60 * 1000;
    if (this.cachedVersion && Date.now() - this.lastVersionFetchTime < ONE_DAY) {
      return this.cachedVersion;
    }

    const withTimeout = (promise, ms = 4000) => {
      let timer = null;
      return Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('version fetch timeout')), ms);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    };

    try {
      const waWebFetched = await withTimeout(this.fetchWaWebVersionImpl({ timeout: 4000 }), 4000);
      if (waWebFetched?.isLatest && Array.isArray(waWebFetched.version) && waWebFetched.version.length === 3) {
        this.cachedVersion = waWebFetched.version;
        this.lastVersionFetchTime = Date.now();
        return waWebFetched.version;
      }
    } catch (err) {
      console.warn(`[${this.id}] fetchLatestWaWebVersion fallback:`, err?.message || err);
    }

    try {
      const baileysFetched = await withTimeout(this.fetchVersionImpl(), 4000);
      if (baileysFetched?.isLatest && Array.isArray(baileysFetched.version) && baileysFetched.version.length === 3) {
        this.cachedVersion = baileysFetched.version;
        this.lastVersionFetchTime = Date.now();
        return baileysFetched.version;
      }
    } catch (err) {
      console.warn(`[${this.id}] fetchLatestBaileysVersion fallback:`, err?.message || err);
    }

    if (this.cachedVersion) return this.cachedVersion;
    // Do not cache static fallback so subsequent reconnects still attempt live WA Web lookup
    return [2, 3000, 1056643362];
  }

  async connect(force = false) {
    if (this.stopped) return;
    if (this.connectPromise) {
      if (!force) {
        return this.connectPromise;
      }
      await this.connectPromise.catch(() => {});
    }
    if (!force && this.sock && this.status === 'connected') {
      return;
    }

    this.connectPromise = this._connectInternal().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async _connectInternal() {
    if (this.stopped) return;
    this._clearReconnectTimer();

    const currentGen = ++this.generation;
    this.status = 'connecting';
    this._emitStatus();

    await this.credsFlushPromise.catch(() => {});
    if (this.authHandle?.flushPendingWrites) {
      await this.authHandle.flushPendingWrites().catch(() => {});
    }
    if (this.sock) {
      this._teardownSocket(this.sock);
      this.sock = null;
    }

    await pruneExpiredSentMessages(this.store).catch(() => {});

    // Always restore persistent Supabase auth state BEFORE instantiating makeWASocket
    const auth = await usePersistentAuthState(this.store, this.id);
    this.authHandle = auth;

    let version;
    if (process.env.WA_WEB_VERSION) {
      version = process.env.WA_WEB_VERSION.split('.').map(Number);
    } else if (this.customFetchVersionImpl) {
      try {
        const fetched = await Promise.race([
          this.customFetchVersionImpl(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('version fetch timeout')), 4000)),
        ]);
        version = fetched.version;
      } catch (err) {
        console.warn(`[${this.id}] custom fetchVersionImpl fallback:`, err?.message || err);
        version = [2, 3000, 1056643362];
      }
    } else {
      version = await this._resolveWhatsAppVersion();
    }

    const keysWithCache = makeCacheableSignalKeyStore(auth.state.keys, this.logger);

    const nextSock = this.makeSocketImpl({
      version,
      auth: {
        creds: auth.state.creds,
        keys: keysWithCache,
      },
      // Decision C: compatible browser identity from expressjs-baileys
      browser: Browsers.ubuntu('Chrome'),
      logger: this.logger,
      printQRInTerminal: false,
      msgRetryCounterCache: this.msgRetryCounterCache,
      // Decision A: persistent sent-message store backing Baileys `getMessage`
      getMessage: async (key) => {
        if (!key?.id) return undefined;
        const msg = await getSentMessage(this.store, this.id, key.id);
        if (!msg) {
          console.warn(`[${this.id}] getMessage miss for MsgID=${key.id} (returning undefined)`);
          return undefined;
        }
        console.log(`[${this.id}] getMessage recovered MsgID=${key.id} from Supabase store`);
        return msg;
      },
    });

    this.sock = nextSock;

    // Serialize creds.update writes sequentially so overlapping events never corrupt or lose saves
    nextSock.ev.on('creds.update', () => {
      if (currentGen !== this.generation || this.stopped) return;
      this.credsFlushPromise = this.credsFlushPromise
        .then(() => auth.saveCreds())
        .catch((err) => {
          console.error(`[${this.id}] creds.update persistence failed:`, err?.message || err);
        });
    });

    nextSock.ev.on('connection.update', async (update) => {
      if (currentGen !== this.generation) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.currentQR = qr;
        try {
          const dataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 6 });
          if (currentGen !== this.generation) return;
          this.currentQrDataUrl = dataUrl;
        } catch {
          if (currentGen !== this.generation) return;
          this.currentQrDataUrl = null;
        }
        this.status = 'qr_ready';
        console.log(`[${this.id}] Fresh QR code generated and ready for Linked Devices scan.`);
        if (this.currentQrDataUrl) {
          this.emit('qr', { qrCode: this.currentQrDataUrl, rawQr: qr, session: this.id });
        }
        this._emitStatus();
      }

      if (connection === 'open') {
        this.status = 'connected';
        this.currentQR = null;
        this.currentQrDataUrl = null;
        this.reconnectAttempts = 0;
        this.consecutive405Count = 0;
        this.lastConnectedAt = new Date().toISOString();
        const phone = this.getConnectedPhoneNumber();
        console.log(`[${this.id}] ✅ WhatsApp connected as ${phone || this.sock?.user?.id || 'unknown'}`);
        this._emitStatus();
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.statusCode;
        const reasonText =
          lastDisconnect?.error?.message || (typeof lastDisconnect?.error === 'string' ? lastDisconnect.error : 'Connection closed');
        const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
        const restartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
        const replaced = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;
        const isVersionRejected405 = statusCode === 405;

        if (isVersionRejected405) {
          this._invalidateCachedVersion();
          this.consecutive405Count += 1;
          console.warn(
            `[${this.id}] ⚠️ WhatsApp rejected client version (405). Invalidated cached WA Web version (consecutive 405s: ${this.consecutive405Count}).`
          );
        } else {
          this.consecutive405Count = 0;
        }

        this.lastDisconnectAt = new Date().toISOString();
        this.lastDisconnectCode = statusCode ?? null;
        this.lastDisconnectReason = String(reasonText);
        this.status = loggedOut ? 'logged_out' : 'disconnected';
        this.sock = null;

        await this.credsFlushPromise.catch(() => {});
        await auth.flushPendingWrites().catch(() => {});

        console.log(
          `[${this.id}] Connection closed (code=${statusCode ?? 'unknown'}, loggedOut=${loggedOut}, restartRequired=${restartRequired}, replaced=${replaced})`
        );

        if (loggedOut) {
          this.currentQR = null;
          this.currentQrDataUrl = null;
          await auth.removeAll().catch(() => {});
          this._emitStatus();
          if (!this.stopped && !this.reconnectTimer) {
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              if (!this.stopped) this.connect().catch(() => {});
            }, RECONNECT_BACKOFF_MS);
          }
          return;
        }

        if (this.stopped) {
          this._emitStatus();
          return;
        }

        if (replaced) {
          this.status = 'reconnecting';
          this._emitStatus();
          if (!this.reconnectTimer) {
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              if (!this.stopped) this.connect().catch(() => {});
            }, 15000);
          }
          return;
        }

        // Decision D: Immediate mandatory restart after pairing (515), 5-second backoff otherwise
        this.status = 'reconnecting';
        this.reconnectAttempts += 1;
        this._emitStatus();

        if (restartRequired) {
          this.connect(true).catch((err) => console.error(`[${this.id}] Immediate 515 restart failed:`, err?.message || err));
        } else if (!this.reconnectTimer) {
          const reconnectDelayMs =
            isVersionRejected405 && this.consecutive405Count >= 3
              ? Math.min(300000, 30000 * this.consecutive405Count)
              : RECONNECT_BACKOFF_MS;
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.stopped) {
              this.connect().catch((err) => console.error(`[${this.id}] Reconnect attempt failed:`, err?.message || err));
            }
          }, reconnectDelayMs);
        }
      }
    });

    nextSock.ev.on('messages.update', (updates) => {
      if (currentGen !== this.generation || !Array.isArray(updates)) return;
      for (const u of updates) {
        const msgId = u?.key?.id;
        if (msgId && u?.update?.status !== undefined) {
          this.recentOutgoingStatuses.set(msgId, {
            status: u.update.status,
            updatedAt: new Date().toISOString(),
          });
          if (this.recentOutgoingStatuses.size > 500) {
            const firstKey = this.recentOutgoingStatuses.keys().next().value;
            this.recentOutgoingStatuses.delete(firstKey);
          }
        }
      }
    });

    nextSock.ev.on('messages.upsert', (upsert) => {
      if (currentGen !== this.generation) return;
      if (upsert?.type !== 'notify' && upsert?.type !== 'append') return;

      for (const msg of upsert.messages || []) {
        const key = msg?.key;
        if (!key?.id) continue;
        const dedupeKey = `${this.id}:${key.id}`;
        if (this.seenMessageIds.has(dedupeKey)) continue;
        this.seenMessageIds.add(dedupeKey);
        if (this.seenMessageIds.size > 2000) {
          const oldest = this.seenMessageIds.values().next().value;
          this.seenMessageIds.delete(oldest);
        }

        if (msg.message) {
          const summary = buildWebhookPayload(
            this.id,
            this.sock?.user?.id,
            msg,
            upsert.type === 'notify' ? 'realtime' : 'sync'
          );
          if (summary) {
            this.recentIncomingMessages.push({
              messageId: summary.data.message_id,
              fromMe: summary.data.from_me,
              isGroup: summary.data.is_group,
              messageType: summary.data.message_type,
              hasText: Boolean(summary.data.text),
              textPreview: summary.data.text ? summary.data.text.slice(0, 120) : undefined,
              timestamp: summary.occurred_at,
              remoteCategory: key.remoteJid?.endsWith('@lid')
                ? 'LID'
                : key.remoteJid?.endsWith('@g.us')
                ? 'GROUP'
                : 'PN',
            });
            if (this.recentIncomingMessages.length > 50) {
              this.recentIncomingMessages.shift();
            }
          }
        } else if (msg.messageStubType) {
          console.warn(
            `[${this.id}] ⚠️ Received undecrypted message stub MsgID=${key.id} remote=${maskJidForSafeLog(key.remoteJid)} stubType=${msg.messageStubType} params=${JSON.stringify(msg.messageStubParameters || [])}`
          );
        }
      }

      if (this.webhookHandler) {
        this.webhookHandler.handleMessagesUpsert(this.id, this.sock?.user?.id, upsert);
      }
    });
  }

  async checkNumber(phone) {
    if (this.status !== 'connected' || !this.sock) {
      throw new Error('not connected');
    }
    const results = await this.sock.onWhatsApp(`${phone}@s.whatsapp.net`);
    const result = results?.[0];
    if (result?.exists) {
      return { exists: true, jid: result.jid };
    }
    return { exists: false };
  }

  async _sendAndStore(jid, content) {
    if (this.status !== 'connected' || !this.sock) {
      throw new Error('not connected');
    }
    const sent = await this.sock.sendMessage(jid, content);
    if (sent?.key?.id && sent.message) {
      try {
        await storeSentMessage(this.store, this.id, sent.key.id, sent.message);
      } catch (err) {
        // Message is already transmitted to WhatsApp and cached in sentMemory; do not turn
        // a background DB upsert error into a failed-send exception that triggers duplicate resends.
        console.warn(`[${this.id}] Warning persisting sent MsgID=${sent.key.id} to Supabase:`, err?.message || err);
      }
    }
    return sent?.key?.id ?? null;
  }

  async sendTextMessage(phone, message) {
    const { exists, jid } = await this.checkNumber(phone);
    if (!exists || !jid) {
      throw new Error('number not registered on WhatsApp');
    }
    return { messageId: await this._sendAndStore(jid, { text: message }), jid };
  }

  async sendMediaMessage(phone, media, caption = '') {
    const { exists, jid } = await this.checkNumber(phone);
    if (!exists || !jid) {
      throw new Error('number not registered on WhatsApp');
    }
    const url = { url: media.url };
    let content;
    switch (media.kind) {
      case 'image':
        content = { image: url, caption };
        break;
      case 'video':
        content = { video: url, caption };
        break;
      case 'audio':
        content = { audio: url, mimetype: media.mimetype };
        break;
      default:
        content = {
          document: url,
          mimetype: media.mimetype,
          fileName: media.filename,
          caption,
        };
    }
    return { messageId: await this._sendAndStore(jid, content), jid };
  }

  async sendContentMessage(phone, content) {
    const { exists, jid } = await this.checkNumber(phone);
    if (!exists || !jid) {
      throw new Error('number not registered on WhatsApp');
    }
    return { messageId: await this._sendAndStore(jid, content), jid };
  }

  restartSocket() {
    this._clearReconnectTimer();
    this.sock?.end(new Error('restart'));
  }

  async restart() {
    this.stopped = true;
    this._clearReconnectTimer();
    this._teardownSocket(this.sock);
    this.sock = null;
    this.status = 'disconnected';
    this.currentQR = null;
    this.currentQrDataUrl = null;
    await this.store.deleteAuthSession(this.id);
    this.stopped = false;
    await this.connect(true);
  }

  async logout() {
    this.stopped = true;
    this._clearReconnectTimer();
    try {
      await this.sock?.logout();
    } catch {
      // Socket may already be closed; still delete session credentials
    }
    this._teardownSocket(this.sock);
    this.sock = null;
    this.status = 'disconnected';
    this.currentQR = null;
    this.currentQrDataUrl = null;
    await this.store.deleteAuthSession(this.id);
    this._emitStatus();
  }

  async stop() {
    this.stopped = true;
    this._clearReconnectTimer();
    this._teardownSocket(this.sock);
    this.sock = null;
    await this.credsFlushPromise.catch(() => {});
    if (this.authHandle?.flushPendingWrites) {
      await this.authHandle.flushPendingWrites().catch(() => {});
    }
    await this.store.flushAll(this.id).catch(() => {});
  }
}

export function createSessionManager({ store, webhookHandler, makeSocketImpl, fetchVersionImpl, logger, onSessionCreated } = {}) {
  const sessions = new Map();

  const getOrCreateSession = (id) => {
    let session = sessions.get(id);
    if (!session) {
      session = new WhatsAppSession(id, {
        store,
        webhookHandler,
        makeSocketImpl,
        fetchVersionImpl,
        logger,
      });
      sessions.set(id, session);
      if (typeof onSessionCreated === 'function') {
        onSessionCreated(session);
      }
      session.connect().catch((err) => {
        console.error(`[${id}] Initial connect error:`, err?.message || err);
      });
    }
    return session;
  };

  const getSessionIfExists = (id) => sessions.get(id) || null;
  const getSessions = () => [...sessions.values()];

  const removeSession = (id) => {
    sessions.delete(id);
  };

  const restoreSessions = async (tenancy) => {
    if (tenancy.mode === 'single') {
      console.log(`[${tenancy.defaultSession}] Preparing the default WhatsApp session...`);
      const s = getOrCreateSession(tenancy.defaultSession);
      return [s];
    }
    const ids = await store.listSessionIds();
    const list = [];
    for (const id of ids) {
      console.log(`[${id}] Restoring WhatsApp session from Supabase...`);
      list.push(getOrCreateSession(id));
    }
    return list;
  };

  const stopAllSessions = async () => {
    await Promise.all(Array.from(sessions.values()).map((s) => s.stop().catch(() => {})));
  };

  return {
    getOrCreateSession,
    getSessionIfExists,
    getSessions,
    removeSession,
    restoreSessions,
    stopAllSessions,
  };
}
