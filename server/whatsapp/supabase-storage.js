import { Mutex } from 'async-mutex';
import { BufferJSON } from 'baileys';

const SENT_MESSAGE_TTL_MS = 7 * 24 * 3600 * 1000;
const IDEMPOTENCY_TTL_MS = 7 * 24 * 3600 * 1000;

/**
 * Durable Supabase-backed storage adapter implementing expressjs-baileys's Store
 * collections (`auth_state`, `sent_messages`, `retry_counts`, `idempotent_requests`,
 * `outbox_events`, and `meta`) with zero reliance on ephemeral local filesystem state.
 *
 * Auth keys automatically use `whatsapp_auth_state` when present OR fall back
 * seamlessly to `app_settings` (`wa_auth:<sessionId>:<key>`), matching Go Grand's
 * existing Supabase PostgreSQL production schema.
 */
export function createSupabaseWhatsAppStore(supabase, options = {}) {
  if (!supabase) {
    throw new Error('[SUPABASE STORE] A configured Supabase client instance is required.');
  }

  const authMutex = new Mutex();
  const sentMutex = new Mutex();
  const retryMutex = new Mutex();
  const idemMutex = new Mutex();
  const outboxMutex = new Mutex();

  const authMemory = new Map(); // sessionId -> Map(keyId -> serializedJsonString)
  const sentMemory = new Map(); // sessionId -> Map(msgId -> { message: string, created_at: number })
  const retryMemory = new Map(); // sessionId -> Map(cacheKey -> { count: number, updatedAt: number })
  const idemMemory = new Map(); // sessionId -> Map(idempotencyKey -> row)
  const outboxMemory = new Map(); // uniqueKey -> OutboxEventRow
  const metaMemory = new Map(); // key -> string
  const hydratedSessions = new Set();

  let targetAuthTable = options.tableName || 'whatsapp_auth_state';
  let useFallbackAppSettings = false;
  let tableDetected = false;
  let lastSaveTimestamp = null;
  let lastSaveError = null;
  let saveOperationsCount = 0;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const withDbRetry = async (opName, fn, maxAttempts = 4) => {
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts) {
          const delayMs = 150 * Math.pow(2, attempt - 1);
          console.warn(`[SUPABASE STORE] Transient error in ${opName} (${attempt}/${maxAttempts}), retrying in ${delayMs}ms: ${err?.message || err}`);
          await sleep(delayMs);
        }
      }
    }
    throw lastErr;
  };

  const detectAuthTable = async () => {
    if (tableDetected) return;
    const { error } = await supabase.from(targetAuthTable).select('key_id').limit(1);
    if (
      error &&
      (error.code === 'PGRST205' ||
        error.code === '42P01' ||
        error.message?.includes('not find the table') ||
        error.message?.includes('does not exist'))
    ) {
      console.log(`[SUPABASE STORE] Table '${targetAuthTable}' not found. Using 'app_settings' for auth key persistence.`);
      targetAuthTable = 'app_settings';
      useFallbackAppSettings = true;
    } else if (error) {
      throw new Error(`Supabase auth table detection failed for '${targetAuthTable}': ${error.message}`);
    } else {
      console.log(`[SUPABASE STORE] ✅ Using dedicated '${targetAuthTable}' table for auth key persistence.`);
    }
    tableDetected = true;
  };

  const getBucket = (map, sessionId) => {
    let bucket = map.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      map.set(sessionId, bucket);
    }
    return bucket;
  };

  const formatAuthKey = (sessionId, keyId) =>
    useFallbackAppSettings ? `wa_auth:${sessionId}:${keyId}` : keyId;

  const serializeRawToJsonb = (serializedJsonString) => JSON.parse(serializedJsonString);

  const deserializeJsonbToString = (value) => {
    if (value === null || value === undefined) return undefined;
    return JSON.stringify(value);
  };

  const sentItemKey = (sessionId, msgId) => `wa_v7_msg:${sessionId}:${msgId}`;
  const retryStoreKey = (sessionId) => `wa_v7_retry:${sessionId}`;
  const idemStoreKey = (sessionId) => `wa_v7_idem:${sessionId}`;
  const metaStoreKey = (key) => `wa_v7_meta:${key}`;
  const outboxStoreKey = 'wa_v7_outbox';

  async function upsertSettingsRow(key, value) {
    const nowIso = new Date().toISOString();
    await withDbRetry(`upsert(${key})`, async () => {
      const { error } = await supabase
        .from('app_settings')
        .upsert({ key, value, updated_at: nowIso }, { onConflict: 'key' });
      if (error) throw error;
    });
  }

  async function readSettingsRow(key) {
    return await withDbRetry(`select(${key})`, async () => {
      const { data, error } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', key)
        .maybeSingle();
      if (error) throw error;
      return data?.value ?? null;
    });
  }

  return {
    getDiagnosticsSummary() {
      return {
        storage_driver: 'supabase',
        auth_table: tableDetected ? targetAuthTable : 'pending_detection',
        fallback_app_settings: useFallbackAppSettings,
        last_auth_state_save_at: lastSaveTimestamp,
        auth_state_save_error: lastSaveError,
        save_operations_count: saveOperationsCount,
      };
    },

    async ensureReady() {
      await detectAuthTable();
    },

    isSessionHydrated(sessionId) {
      return hydratedSessions.has(sessionId);
    },

    async hydrateSession(sessionId) {
      await detectAuthTable();
      const authBucket = getBucket(authMemory, sessionId);
      const sentBucket = getBucket(sentMemory, sessionId);
      const retryBucket = getBucket(retryMemory, sessionId);
      const idemBucket = getBucket(idemMemory, sessionId);

      const fetchPaginated = async (opName, buildQuery) => {
        const pageSize = 1000;
        let offset = 0;
        const all = [];
        while (true) {
          const page = await withDbRetry(opName, async () => {
            let q = buildQuery();
            if (typeof q.range === 'function') {
              q = q.range(offset, offset + pageSize - 1);
            }
            const { data, error } = await q;
            if (error) throw error;
            return data || [];
          });
          all.push(...page);
          if (page.length < pageSize || typeof buildQuery().range !== 'function') break;
          offset += pageSize;
        }
        return all;
      };

      // 1. Load all auth rows (creds + Signal keys + LID mappings) for session BEFORE socket init
      if (useFallbackAppSettings) {
        const prefix = `wa_auth:${sessionId}:`;
        const rows = await fetchPaginated(`hydrateAuth(${sessionId})`, () => {
          let q = supabase.from('app_settings').select('key, value').like('key', `${prefix}%`);
          if (typeof q.order === 'function') q = q.order('key', { ascending: true });
          return q;
        });
        authBucket.clear();
        for (const row of rows) {
          if (typeof row?.key === 'string' && row.key.startsWith(prefix) && row.value != null) {
            const keyId = row.key.slice(prefix.length);
            authBucket.set(keyId, deserializeJsonbToString(row.value));
          }
        }
      } else {
        const rows = await fetchPaginated(`hydrateAuth(${sessionId})`, () => {
          let q = supabase.from(targetAuthTable).select('key_id, value').eq('session_id', sessionId);
          if (typeof q.order === 'function') q = q.order('key_id', { ascending: true });
          return q;
        });
        authBucket.clear();
        for (const row of rows) {
          if (typeof row?.key_id === 'string' && row.value != null) {
            authBucket.set(row.key_id, deserializeJsonbToString(row.value));
          }
        }
      }

      // 2. Load recent sent messages (<= 7d) into memory for instant getMessage retry response
      const sentPrefix = `wa_v7_msg:${sessionId}:`;
      try {
        const msgRows = await fetchPaginated(`hydrateSent(${sessionId})`, () => {
          let q = supabase.from('app_settings').select('key, value').like('key', `${sentPrefix}%`);
          if (typeof q.order === 'function') q = q.order('key', { ascending: true });
          return q;
        });
        const cutoff = Date.now() - SENT_MESSAGE_TTL_MS;
        sentBucket.clear();
        for (const row of msgRows) {
          if (typeof row?.key === 'string' && row.key.startsWith(sentPrefix) && row.value) {
            const msgId = row.key.slice(sentPrefix.length);
            const createdAt = Number(row.value.created_at || 0);
            if (!createdAt || createdAt >= cutoff) {
              const serialized =
                typeof row.value.message === 'string'
                  ? row.value.message
                  : JSON.stringify(row.value.message);
              sentBucket.set(msgId, { message: serialized, created_at: createdAt || Date.now() });
            }
          }
        }
      } catch (err) {
        console.warn(`[SUPABASE STORE] Warning hydrating sent_messages for '${sessionId}':`, err?.message || err);
      }

      // 3. Load external retry counter cache
      try {
        const rawRetry = await readSettingsRow(retryStoreKey(sessionId));
        retryBucket.clear();
        if (rawRetry && typeof rawRetry === 'object') {
          for (const [k, v] of Object.entries(rawRetry)) {
            if (typeof v === 'number') {
              retryBucket.set(k, { count: v, updatedAt: Date.now() });
            } else if (v && typeof v === 'object' && typeof v.count === 'number') {
              retryBucket.set(k, { count: v.count, updatedAt: Number(v.updatedAt || Date.now()) });
            }
          }
        }
      } catch (err) {
        console.warn(`[SUPABASE STORE] Warning hydrating retry_counts for '${sessionId}':`, err?.message || err);
      }

      // 4. Load idempotency requests (resetting any stale 'processing' rows left by a prior restart)
      try {
        const rawIdem = await readSettingsRow(idemStoreKey(sessionId));
        idemBucket.clear();
        let resetStaleProcessing = false;
        if (rawIdem && typeof rawIdem === 'object') {
          const cutoff = Date.now() - IDEMPOTENCY_TTL_MS;
          for (const [k, row] of Object.entries(rawIdem)) {
            if (row && Number(row.created_at || 0) >= cutoff) {
              if (row.status === 'processing') {
                idemBucket.set(k, {
                  ...row,
                  status: 'failed',
                  response_body: JSON.stringify({
                    success: false,
                    status: 'unconfirmed',
                    error: 'Server restarted before delivery confirmation.',
                  }),
                  completed_at: Date.now(),
                });
                resetStaleProcessing = true;
              } else {
                idemBucket.set(k, row);
              }
            }
          }
        }
        if (resetStaleProcessing) {
          this.persistIdemMap(sessionId).catch(() => {});
        }
      } catch (err) {
        console.warn(`[SUPABASE STORE] Warning hydrating idempotency for '${sessionId}':`, err?.message || err);
      }

      hydratedSessions.add(sessionId);
      return {
        authRows: authBucket.size,
        sentMessages: sentBucket.size,
        retryEntries: retryBucket.size,
        table: targetAuthTable,
      };
    },

    getAuth(sessionId, key) {
      return authMemory.get(sessionId)?.get(key);
    },

    async fetchAuthFromDb(sessionId, keyId) {
      await detectAuthTable();
      const bucket = getBucket(authMemory, sessionId);
      if (bucket.has(keyId)) return bucket.get(keyId);
      if (useFallbackAppSettings) {
        const val = await readSettingsRow(formatAuthKey(sessionId, keyId));
        const str = deserializeJsonbToString(val);
        if (str !== undefined) bucket.set(keyId, str);
        return str;
      }
      const row = await withDbRetry(`getAuth(${keyId})`, async () => {
        const { data, error } = await supabase
          .from(targetAuthTable)
          .select('value')
          .eq('session_id', sessionId)
          .eq('key_id', keyId)
          .maybeSingle();
        if (error) throw error;
        return data;
      });
      const str = deserializeJsonbToString(row?.value);
      if (str !== undefined) bucket.set(keyId, str);
      return str;
    },

    async writeAuthBatch(sessionId, entries) {
      await detectAuthTable();
      return await authMutex.runExclusive(async () => {
        const bucket = getBucket(authMemory, sessionId);
        const upserts = [];
        const deletes = [];
        const nowIso = new Date().toISOString();

        for (const [keyId, serializedValue] of entries) {
          if (serializedValue !== null && serializedValue !== undefined) {
            const parsedValue = serializeRawToJsonb(serializedValue);
            if (useFallbackAppSettings) {
              upserts.push({ key: formatAuthKey(sessionId, keyId), value: parsedValue, updated_at: nowIso });
            } else {
              upserts.push({ session_id: sessionId, key_id: keyId, value: parsedValue, updated_at: nowIso });
            }
          } else {
            deletes.push(useFallbackAppSettings ? formatAuthKey(sessionId, keyId) : keyId);
          }
        }

        const chunkSize = 50;
        const onConflict = useFallbackAppSettings ? 'key' : 'session_id,key_id';

        try {
          for (let i = 0; i < upserts.length; i += chunkSize) {
            const chunk = upserts.slice(i, i + chunkSize);
            await withDbRetry(`auth.upsert(${i})`, async () => {
              const { error } = await supabase.from(targetAuthTable).upsert(chunk, { onConflict });
              if (error) throw error;
            });
            saveOperationsCount += chunk.length;
          }

          for (let i = 0; i < deletes.length; i += chunkSize) {
            const chunk = deletes.slice(i, i + chunkSize);
            await withDbRetry(`auth.delete(${i})`, async () => {
              if (useFallbackAppSettings) {
                const { error } = await supabase.from(targetAuthTable).delete().in('key', chunk);
                if (error) throw error;
              } else {
                const { error } = await supabase
                  .from(targetAuthTable)
                  .delete()
                  .eq('session_id', sessionId)
                  .in('key_id', chunk);
                if (error) throw error;
              }
            });
            saveOperationsCount += chunk.length;
          }

          // Commit in-memory mirror strictly AFTER Supabase confirms durable persistence
          for (const [keyId, serializedValue] of entries) {
            if (serializedValue !== null && serializedValue !== undefined) {
              bucket.set(keyId, serializedValue);
            } else {
              bucket.delete(keyId);
            }
          }

          lastSaveTimestamp = nowIso;
          lastSaveError = null;
        } catch (err) {
          lastSaveError = err?.message || String(err);
          throw err;
        }
      });
    },

    async deleteAuthSession(sessionId) {
      await detectAuthTable();
      return await authMutex.runExclusive(async () => {
        if (useFallbackAppSettings) {
          const prefix = `wa_auth:${sessionId}:`;
          await withDbRetry(`clearAuth(${sessionId})`, async () => {
            const { error } = await supabase
              .from('app_settings')
              .delete()
              .gte('key', prefix)
              .lt('key', `${prefix}\uffff`);
            if (error) throw error;
          });
        } else {
          await withDbRetry(`clearAuth(${sessionId})`, async () => {
            const { error } = await supabase
              .from(targetAuthTable)
              .delete()
              .eq('session_id', sessionId);
            if (error) throw error;
          });
        }
        authMemory.delete(sessionId);
      });
    },

    async listSessionIds() {
      await detectAuthTable();
      if (useFallbackAppSettings) {
        const { data, error } = await supabase
          .from('app_settings')
          .select('key')
          .like('key', 'wa_auth:%:creds');
        if (error) return Array.from(authMemory.keys());
        const ids = new Set();
        for (const row of data || []) {
          const m = typeof row?.key === 'string' ? row.key.match(/^wa_auth:([^:]+):creds$/) : null;
          if (m?.[1]) ids.add(m[1]);
        }
        return Array.from(ids);
      }
      const { data, error } = await supabase
        .from(targetAuthTable)
        .select('session_id')
        .eq('key_id', 'creds');
      if (error) return Array.from(authMemory.keys());
      return Array.from(new Set((data || []).map((r) => r.session_id).filter(Boolean)));
    },

    countAuthRows(sessionId) {
      return authMemory.get(sessionId)?.size ?? 0;
    },

    async countPersistedAuthRows(sessionId) {
      await detectAuthTable();
      if (useFallbackAppSettings) {
        const { count, error } = await supabase
          .from('app_settings')
          .select('key', { count: 'exact', head: true })
          .like('key', `wa_auth:${sessionId}:%`);
        if (error) throw error;
        return count || 0;
      }
      const { count, error } = await supabase
        .from(targetAuthTable)
        .select('key_id', { count: 'exact', head: true })
        .eq('session_id', sessionId);
      if (error) throw error;
      return count || 0;
    },

    async setSentMessage(sessionId, msgId, serializedMessage, createdAt = Date.now()) {
      const bucket = getBucket(sentMemory, sessionId);
      bucket.set(msgId, { message: serializedMessage, created_at: createdAt });
      return await sentMutex.runExclusive(async () => {
        await upsertSettingsRow(sentItemKey(sessionId, msgId), {
          message: JSON.parse(serializedMessage),
          created_at: createdAt,
        });
      });
    },

    getSentMessageSync(sessionId, msgId) {
      return sentMemory.get(sessionId)?.get(msgId)?.message;
    },

    async getSentMessage(sessionId, msgId) {
      const cached = sentMemory.get(sessionId)?.get(msgId)?.message;
      if (cached) return cached;
      try {
        const row = await readSettingsRow(sentItemKey(sessionId, msgId));
        if (row && row.message) {
          const serialized =
            typeof row.message === 'string' ? row.message : JSON.stringify(row.message);
          getBucket(sentMemory, sessionId).set(msgId, {
            message: serialized,
            created_at: Number(row.created_at || Date.now()),
          });
          return serialized;
        }
      } catch (err) {
        console.warn(`[SUPABASE STORE] Warning reading sent message '${msgId}':`, err?.message || err);
      }
      return undefined;
    },

    async deleteExpiredSentMessages(before) {
      for (const bucket of sentMemory.values()) {
        for (const [msgId, row] of bucket.entries()) {
          if (row.created_at < before) bucket.delete(msgId);
        }
      }
      try {
        const { data, error } = await supabase
          .from('app_settings')
          .select('key, value')
          .like('key', 'wa_v7_msg:%');
        if (error || !Array.isArray(data)) return;
        const expiredKeys = data
          .filter((r) => r?.value?.created_at && Number(r.value.created_at) < before)
          .map((r) => r.key);
        for (let i = 0; i < expiredKeys.length; i += 50) {
          await supabase.from('app_settings').delete().in('key', expiredKeys.slice(i, i + 50));
        }
      } catch (err) {
        console.warn('[SUPABASE STORE] Warning cleaning expired sent messages:', err?.message || err);
      }
    },

    getRetryCount(sessionId, key) {
      return retryMemory.get(sessionId)?.get(key)?.count;
    },

    setRetryCount(sessionId, key, count) {
      const bucket = getBucket(retryMemory, sessionId);
      bucket.set(key, { count, updatedAt: Date.now() });
      this.persistRetryMap(sessionId).catch(() => {});
      return true;
    },

    deleteRetryCount(sessionId, key) {
      const deleted = retryMemory.get(sessionId)?.delete(key) ?? false;
      if (deleted) {
        this.persistRetryMap(sessionId).catch(() => {});
      }
      return deleted;
    },

    flushRetryCounts(sessionId) {
      retryMemory.get(sessionId)?.clear();
      this.persistRetryMap(sessionId).catch(() => {});
    },

    async persistRetryMap(sessionId) {
      return await retryMutex.runExclusive(async () => {
        const bucket = retryMemory.get(sessionId);
        const cutoff = Date.now() - 24 * 3600 * 1000;
        const payload = {};
        if (bucket) {
          for (const [k, v] of bucket.entries()) {
            if (!v.updatedAt || v.updatedAt >= cutoff) {
              payload[k] = v;
            }
          }
        }
        await upsertSettingsRow(retryStoreKey(sessionId), payload);
      });
    },

    getIdempotentRequest(sessionId, key) {
      return idemMemory.get(sessionId)?.get(key);
    },

    insertIdempotentRequest(row) {
      const bucket = getBucket(idemMemory, row.sessionId);
      if (bucket.has(row.idempotencyKey)) return false;
      bucket.set(row.idempotencyKey, {
        session_id: row.sessionId,
        idempotency_key: row.idempotencyKey,
        request_hash: row.requestHash,
        status: 'processing',
        response_body: null,
        message_id: null,
        created_at: row.createdAt,
        completed_at: null,
      });
      this.persistIdemMap(row.sessionId).catch(() => {});
      return true;
    },

    updateIdempotentRequest(sessionId, key, patch) {
      const row = idemMemory.get(sessionId)?.get(key);
      if (!row) return;
      row.status = patch.status;
      if (patch.responseBody !== undefined) row.response_body = patch.responseBody;
      if (patch.messageId !== undefined) row.message_id = patch.messageId;
      if (patch.completedAt !== undefined) row.completed_at = patch.completedAt;
      if (patch.createdAt !== undefined) row.created_at = patch.createdAt;
      this.persistIdemMap(sessionId).catch(() => {});
    },

    deleteExpiredIdempotentRequests(before) {
      for (const [sid, bucket] of idemMemory.entries()) {
        for (const [k, row] of bucket.entries()) {
          if (row.created_at < before) bucket.delete(k);
        }
        this.persistIdemMap(sid).catch(() => {});
      }
    },

    async persistIdemMap(sessionId) {
      return await idemMutex.runExclusive(async () => {
        const bucket = idemMemory.get(sessionId);
        const obj = bucket ? Object.fromEntries(bucket.entries()) : {};
        await upsertSettingsRow(idemStoreKey(sessionId), obj);
      });
    },

    async getMetaAsync(key) {
      if (metaMemory.has(key)) return metaMemory.get(key);
      const val = await readSettingsRow(metaStoreKey(key));
      if (typeof val === 'string') {
        metaMemory.set(key, val);
        return val;
      }
      return undefined;
    },

    getMeta(key) {
      return metaMemory.get(key);
    },

    setMeta(key, value) {
      metaMemory.set(key, value);
      upsertSettingsRow(metaStoreKey(key), value).catch(() => {});
    },

    insertOutboxEvent(row) {
      const compositeKey = `${row.sessionId}\0${row.messageId}\0${row.eventType}`;
      if (outboxMemory.has(compositeKey)) return false;
      outboxMemory.set(compositeKey, {
        id: row.id,
        session_id: row.sessionId,
        message_id: row.messageId,
        event_type: row.eventType,
        payload: row.payload,
        status: 'pending',
        attempts: 0,
        next_attempt_at: row.nextAttemptAt,
        last_error: null,
        delivered_at: null,
        created_at: row.createdAt,
      });
      this.persistOutbox().catch(() => {});
      return true;
    },

    claimDueOutboxEvents(now, limit) {
      const due = Array.from(outboxMemory.values())
        .filter((r) => r.status === 'pending' && r.next_attempt_at <= now)
        .sort((a, b) => a.next_attempt_at - b.next_attempt_at || a.created_at - b.created_at)
        .slice(0, limit);
      for (const r of due) r.status = 'processing';
      if (due.length) this.persistOutbox().catch(() => {});
      return due.map((r) => ({ ...r }));
    },

    markOutboxDelivered(id, attempts, deliveredAt) {
      const row = Array.from(outboxMemory.values()).find((r) => r.id === id);
      if (row) {
        row.status = 'delivered';
        row.attempts = attempts;
        row.delivered_at = deliveredAt;
        row.last_error = null;
        this.persistOutbox().catch(() => {});
      }
    },

    markOutboxRetry(id, attempts, nextAttemptAt, lastError) {
      const row = Array.from(outboxMemory.values()).find((r) => r.id === id);
      if (row) {
        row.status = 'pending';
        row.attempts = attempts;
        row.next_attempt_at = nextAttemptAt;
        row.last_error = lastError;
        this.persistOutbox().catch(() => {});
      }
    },

    markOutboxFailed(id, attempts, lastError) {
      const row = Array.from(outboxMemory.values()).find((r) => r.id === id);
      if (row) {
        row.status = 'failed';
        row.attempts = attempts;
        row.last_error = lastError;
        this.persistOutbox().catch(() => {});
      }
    },

    resetProcessingOutboxEvents() {
      let count = 0;
      for (const row of outboxMemory.values()) {
        if (row.status === 'processing') {
          row.status = 'pending';
          count += 1;
        }
      }
      if (count) this.persistOutbox().catch(() => {});
      return count;
    },

    deleteExpiredOutboxEvents(before) {
      let changed = false;
      for (const [k, row] of outboxMemory.entries()) {
        if ((row.status === 'delivered' || row.status === 'failed') && row.created_at < before) {
          outboxMemory.delete(k);
          changed = true;
        }
      }
      if (changed) this.persistOutbox().catch(() => {});
    },

    async persistOutbox() {
      return await outboxMutex.runExclusive(async () => {
        const list = Array.from(outboxMemory.values()).slice(-500);
        await upsertSettingsRow(outboxStoreKey, list);
      });
    },

    async flushAll(sessionId) {
      await authMutex.runExclusive(async () => {});
      await sentMutex.runExclusive(async () => {});
      if (sessionId) {
        await this.persistRetryMap(sessionId).catch(() => {});
        await this.persistIdemMap(sessionId).catch(() => {});
      }
      await outboxMutex.runExclusive(async () => {});
    },
  };
}
