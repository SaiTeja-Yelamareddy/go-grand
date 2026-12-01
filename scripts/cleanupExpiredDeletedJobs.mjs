import { createClient } from '@supabase/supabase-js';

/**
 * Idempotent daily cleanup for expired 7-day soft-deleted vehicle records.
 * Never touches public.jobs or customer records. Logs counts only (no PII).
 */
export async function runDeletedJobsCleanup(dbClient, nowMs = Date.now()) {
  const cutoffIso = new Date(nowMs).toISOString();

  // 1. Prefer dedicated deleted_jobs table
  const { data: tableRows, error: tableErr } = await dbClient
    .from('deleted_jobs')
    .delete()
    .lte('expires_at', cutoffIso)
    .select('id');

  if (!tableErr) {
    const removed = Array.isArray(tableRows) ? tableRows.length : 0;
    console.log(`[CLEANUP] deleted_jobs cleanup complete: removed=${removed}, cutoff=${cutoffIso}`);
    return { source: 'deleted_jobs', removedCount: removed };
  }

  const isMissingTable =
    tableErr.code === 'PGRST205' ||
    tableErr.code === '42P01' ||
    String(tableErr.message || '').toLowerCase().includes('deleted_jobs');

  if (!isMissingTable) {
    throw new Error(`deleted_jobs cleanup failed: ${tableErr.message}`);
  }

  // 2. Fallback for legacy app_settings storage if SQL migration is pending
  const { data: legacyData, error: legacyErr } = await dbClient
    .from('app_settings')
    .select('value')
    .eq('key', 'deleted_jobs')
    .maybeSingle();

  if (legacyErr) {
    throw new Error(`legacy deleted_jobs fetch failed: ${legacyErr.message}`);
  }

  const jobs = Array.isArray(legacyData?.value?.jobs) ? legacyData.value.jobs : [];
  const activeDeleted = jobs.filter((item) => {
    if (!item || !item.id) return false;
    const deletedMs = item.deletedAt ? new Date(item.deletedAt).getTime() : nowMs;
    const expiresMs = item.expiresAt
      ? new Date(item.expiresAt).getTime()
      : deletedMs + 7 * 24 * 60 * 60 * 1000;
    return Number.isFinite(expiresMs) && expiresMs > nowMs;
  });

  const removedCount = jobs.length - activeDeleted.length;
  if (removedCount > 0) {
    const { error: saveErr } = await dbClient
      .from('app_settings')
      .upsert({
        key: 'deleted_jobs',
        value: { jobs: activeDeleted },
        updated_at: cutoffIso,
      });
    if (saveErr) {
      throw new Error(`legacy deleted_jobs save failed: ${saveErr.message}`);
    }
  }

  console.log(`[CLEANUP] legacy app_settings deleted_jobs cleanup complete: removed=${removedCount}, remaining=${activeDeleted.length}`);
  return { source: 'app_settings', removedCount };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}`) {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) {
    console.error('[CLEANUP] Missing SUPABASE_URL or SUPABASE_KEY environment variables.');
    process.exit(1);
  }
  const client = createClient(url, key, { auth: { persistSession: false } });
  runDeletedJobsCleanup(client)
    .then((res) => {
      console.log('[CLEANUP] Result:', res);
      process.exit(0);
    })
    .catch((err) => {
      console.error('[CLEANUP] Failed:', err.message);
      process.exit(1);
    });
}
