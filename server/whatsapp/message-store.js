import { BufferJSON } from 'baileys';

const RETENTION_MS = 7 * 24 * 3600 * 1000;

/**
 * Decision A: Persistent Sent Message Store backing Baileys' `getMessage` retry contract.
 * Keeps entries for 7 days in Supabase and revives binary proto fields via BufferJSON.
 */
export async function pruneExpiredSentMessages(store) {
  await store.deleteExpiredSentMessages(Date.now() - RETENTION_MS);
}

export async function storeSentMessage(store, sessionId, msgId, message) {
  if (!msgId || !message) return;
  const serialized = JSON.stringify(message, BufferJSON.replacer);
  await store.setSentMessage(sessionId, msgId, serialized, Date.now());
}

export async function getSentMessage(store, sessionId, msgId) {
  if (!msgId) return undefined;
  const raw = await store.getSentMessage(sessionId, msgId);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw, BufferJSON.reviver);
  } catch (err) {
    console.warn(`[MESSAGE STORE] Failed reviving sent message '${msgId}':`, err?.message || err);
    return undefined;
  }
}

