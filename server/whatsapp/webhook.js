import { createHmac, randomUUID } from 'node:crypto';

export function signWebhookPayload(secret, timestamp, body) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export const toNumber = (value) =>
  typeof value === 'object' && value?.toNumber ? value.toNumber() : Number(value);

export function unwrapMessage(input) {
  let message = input;
  for (let i = 0; i < 5; i += 1) {
    const next =
      message?.ephemeralMessage?.message ??
      message?.viewOnceMessage?.message ??
      message?.viewOnceMessageV2?.message ??
      message?.viewOnceMessageV2Extension?.message ??
      message?.documentWithCaptionMessage?.message ??
      message?.editedMessage?.message ??
      message?.protocolMessage?.editedMessage;
    if (!next) break;
    message = next;
  }
  return message;
}

export function extractContent(input) {
  const msg = unwrapMessage(input);
  if (typeof msg?.conversation === 'string') {
    return { message_type: 'text', text: msg.conversation };
  }
  if (typeof msg?.extendedTextMessage?.text === 'string') {
    return { message_type: 'text', text: msg.extendedTextMessage.text };
  }
  const map = [
    ['imageMessage', 'image'],
    ['videoMessage', 'video'],
    ['audioMessage', 'audio'],
    ['documentMessage', 'document'],
    ['stickerMessage', 'sticker'],
  ];
  for (const [key, type] of map) {
    const m = msg?.[key];
    if (!m) continue;
    const media = {};
    if (m.mimetype) media.mimetype = m.mimetype;
    if (m.fileLength != null) media.size_bytes = toNumber(m.fileLength);
    if (m.fileName) media.file_name = m.fileName;
    if (m.width != null) media.width = toNumber(m.width);
    if (m.height != null) media.height = toNumber(m.height);
    if (m.seconds != null) media.duration_seconds = toNumber(m.seconds);
    if (m.caption) media.caption = m.caption;
    return { message_type: type, media };
  }
  return { message_type: 'unknown' };
}

export function buildWebhookPayload(sessionId, accountJid, msg, deliveryContext) {
  if (!msg?.message || !msg?.key?.id || !msg?.key?.remoteJid) return null;
  const rawTs = msg.messageTimestamp ?? Math.floor(Date.now() / 1000);
  const timestamp = toNumber(rawTs);
  if (!Number.isFinite(timestamp)) return null;
  const isGroup = msg.key.remoteJid.endsWith('@g.us');
  const content = extractContent(msg.message);
  return {
    version: '1.0',
    event: 'whatsapp.message.received',
    event_id: `${sessionId}:${msg.key.id}`,
    session: sessionId,
    occurred_at: new Date(timestamp * 1000).toISOString(),
    delivery_context: deliveryContext,
    account: { jid: accountJid ?? '' },
    data: {
      message_id: msg.key.id,
      chat_id: msg.key.remoteJid,
      sender_id: isGroup ? (msg.key.participant ?? msg.key.remoteJid) : msg.key.remoteJid,
      ...(msg.pushName ? { sender_name: msg.pushName } : {}),
      from_me: Boolean(msg.key.fromMe),
      is_group: isGroup,
      ...content,
      timestamp,
    },
  };
}

export function createWebhookHandler(store, webhookConfig) {
  let enabledAt;

  const ensureWebhookEnabledAt = () => {
    if (enabledAt !== undefined) return enabledAt;
    const saved = store.getMeta('webhook_enabled_at');
    enabledAt = saved ? Number(saved) : Date.now();
    if (!saved) {
      store.setMeta('webhook_enabled_at', String(enabledAt));
    }
    return enabledAt;
  };

  const handleMessagesUpsert = (sessionId, accountJid, upsert) => {
    if (!webhookConfig?.enabled) return;
    const cutoff = ensureWebhookEnabledAt();
    for (const message of upsert.messages || []) {
      try {
        const key = message?.key;
        if (!message?.message || !key?.id || !key?.remoteJid) continue;
        if (key.fromMe && !webhookConfig.includeFromMe) continue;
        if (key.remoteJid === 'status@broadcast') continue;
        if (key.remoteJid.endsWith('@g.us') && !webhookConfig.includeGroups) continue;
        if (
          upsert.type === 'append' &&
          (!webhookConfig.processAppend || toNumber(message.messageTimestamp) * 1000 < cutoff)
        ) {
          continue;
        }
        const payload = buildWebhookPayload(
          sessionId,
          accountJid,
          message,
          upsert.type === 'notify' ? 'realtime' : 'sync'
        );
        if (payload) {
          const now = Date.now();
          store.insertOutboxEvent({
            id: randomUUID(),
            sessionId,
            messageId: key.id,
            eventType: payload.event,
            payload: JSON.stringify(payload),
            nextAttemptAt: now,
            createdAt: now,
          });
        }
      } catch (err) {
        console.error(`[${sessionId}] Failed capturing incoming webhook payload:`, err?.message || err);
      }
    }
  };

  const startDispatcher = (opts = {}) => {
    if (!webhookConfig?.enabled) {
      return { stop() {} };
    }
    ensureWebhookEnabledAt();
    const poll = opts.pollIntervalMs ?? 1000;
    const batchSize = opts.batchSize ?? 10;
    const backoff = opts.backoffScheduleMs ?? [0, 5000, 15000, 60000, 300000, 900000, 3600000, 21600000];
    const retention = opts.retentionMs ?? 604800000;
    const fetchImpl = opts.fetchImpl ?? fetch;
    const PERMANENT = new Set([400, 401, 403, 404, 405, 410, 422]);
    const RETRYABLE = new Set([408, 425, 429]);

    let stopped = false;
    let timer;
    let lastPrune = 0;

    store.resetProcessingOutboxEvents();

    const prune = (now) => {
      if (now - lastPrune >= 3600000) {
        store.deleteExpiredOutboxEvents(now - retention);
        store.deleteExpiredIdempotentRequests(now - retention);
        lastPrune = now;
      }
    };
    prune(Date.now());

    const retryAfter = (res) => {
      const raw = res.headers.get('retry-after');
      if (!raw) return 0;
      const seconds = Number(raw);
      if (Number.isFinite(seconds)) return seconds * 1000;
      const dt = Date.parse(raw);
      return Number.isFinite(dt) ? Math.max(0, dt - Date.now()) : 0;
    };

    const deliver = async (row) => {
      const attempts = row.attempts + 1;
      let error = '';
      let response;
      try {
        const timestamp = String(Date.now());
        response = await fetchImpl(webhookConfig.url, {
          method: 'POST',
          body: row.payload,
          signal: AbortSignal.timeout(webhookConfig.timeoutMs),
          headers: {
            'Content-Type': 'application/json',
            'X-WA-Event': row.event_type,
            'X-WA-Event-ID': `${row.session_id}:${row.message_id}`,
            'X-WA-Timestamp': timestamp,
            'X-WA-Signature': `sha256=${signWebhookPayload(webhookConfig.secret, timestamp, row.payload)}`,
            'User-Agent': 'go-grand-whatsapp-webhook/1.0',
          },
        });
        if (response.ok) {
          store.markOutboxDelivered(row.id, attempts, Date.now());
          return;
        }
        error = `HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`;
        if (PERMANENT.has(response.status) || (!RETRYABLE.has(response.status) && response.status < 500)) {
          store.markOutboxFailed(row.id, attempts, error);
          return;
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      if (attempts >= webhookConfig.maxAttempts) {
        store.markOutboxFailed(row.id, attempts, error);
        return;
      }
      const base = backoff[Math.min(row.attempts, backoff.length - 1)] ?? 0;
      let delay = Math.round(base * (0.8 + Math.random() * 0.4));
      if (response?.status === 429) {
        delay = Math.min(21600000, Math.max(delay, retryAfter(response)));
      }
      store.markOutboxRetry(row.id, attempts, Date.now() + delay, error);
    };

    const tick = async () => {
      if (stopped) return;
      const now = Date.now();
      prune(now);
      const rows = store.claimDueOutboxEvents(now, batchSize);
      for (const row of rows) {
        if (stopped) break;
        await deliver(row);
      }
      if (!stopped) {
        timer = setTimeout(tick, rows.length === batchSize ? 50 : poll);
      }
    };
    timer = setTimeout(tick, 0);

    return {
      stop() {
        stopped = true;
        if (timer) clearTimeout(timer);
      },
    };
  };

  return { handleMessagesUpsert, startDispatcher };
}

