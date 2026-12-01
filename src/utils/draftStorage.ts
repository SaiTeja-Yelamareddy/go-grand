import { supabase } from '../config/supabaseClient';
import {
  isOwnerAuthenticated,
  getCurrentStaff,
  getSupabaseAccessToken,
} from '../config/authConfig';

async function ensureOwnerSupabaseJwt(dbClient: any): Promise<void> {
  if (dbClient !== supabase) return;
  const token = await getSupabaseAccessToken();
  if (!token) {
    throw new Error('Unauthorized: Owner Supabase session is unavailable. Please log in again.');
  }
}

export interface JobRecord {
  id: string;
  vehicleNumber: string;
  customerName: string;
  phoneNumber: string;
  vehicleName?: string;
  location?: string;
  description?: string;
  services: string[] | string;
  service?: string;
  price: string;
  discount?: string;
  email?: string;
  address?: string;
  billNo?: string;
  status?: string;
  createdBy?: string;
  createdById?: string;
  createdAt: string;
}

export const JOBS_STORAGE_KEY = 'go-ground-jobs';
export const DRAFTS_STORAGE_KEY = 'go-ground-drafts';
export const DELETED_JOBS_STORAGE_KEY = 'go-ground-deleted-jobs';
const DELETED_JOBS_SETTINGS_KEY = 'deleted_jobs';
const DELETED_JOBS_TABLE = 'deleted_jobs';
export const DELETED_JOB_RETENTION_DAYS = 7;
export const DELETED_JOB_RETENTION_MS = DELETED_JOB_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export interface DeletedJobRecord extends JobRecord {
  deletedAt: string;
  deletedBy?: string;
  expiresAt: string;
}

export interface RetentionStatus {
  expired: boolean;
  remainingMs: number;
  remainingDays: number;
  remainingHours: number;
  label: string;
}

export function getRemainingRetention(
  expiresAt: string,
  nowMs: number = Date.now()
): RetentionStatus {
  const expiresMs = new Date(expiresAt).getTime();
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    return {
      expired: true,
      remainingMs: 0,
      remainingDays: 0,
      remainingHours: 0,
      label: 'Expired',
    };
  }
  const remainingMs = expiresMs - nowMs;
  const remainingHours = Math.max(1, Math.ceil(remainingMs / (60 * 60 * 1000)));
  const remainingDays = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
  const label =
    remainingMs >= 24 * 60 * 60 * 1000
      ? `${remainingDays} ${remainingDays === 1 ? 'Day' : 'Days'} Left`
      : 'Expires Today';
  return {
    expired: false,
    remainingMs,
    remainingDays,
    remainingHours,
    label,
  };
}

// Convert DB snake_case row to JobRecord
export function mapRowToJobRecord(row: any): JobRecord {
  const serviceList: string[] = Array.isArray(row.services)
    ? row.services
    : typeof row.services === 'string' && row.services.trim()
    ? row.services.split(',').map((s: string) => s.trim())
    : row.service
    ? [row.service]
    : [];

  return {
    id: String(row.id || ''),
    vehicleNumber: String(row.vehicle_number || row.vehicleNumber || ''),
    customerName: String(row.customer_name || row.customerName || ''),
    phoneNumber: String(row.phone_number || row.phoneNumber || ''),
    vehicleName: String(row.vehicle_name || row.vehicleName || ''),
    location: String(row.location || ''),
    description: String(row.description || ''),
    services: serviceList,
    service: serviceList.join(', '),
    price: String(row.price || '0'),
    discount: String(row.discount || ''),
    email: String(row.email || ''),
    address: String(row.address || ''),
    billNo: String(row.bill_no || row.billNo || ''),
    status: String(row.status || 'pending'),
    createdBy: String(row.created_by || row.createdBy || ''),
    createdById: String(row.created_by_id || row.createdById || ''),
    createdAt: String(row.created_at || row.createdAt || new Date().toISOString()),
  };
}

// Convert JobRecord to DB snake_case row (strictly streamlined fields for Supabase)
export function mapJobRecordToRow(job: JobRecord): any {
  const serviceList = Array.isArray(job.services)
    ? job.services
    : typeof job.services === 'string' && job.services.trim()
    ? job.services.split(',').map((s) => s.trim())
    : job.service
    ? [job.service]
    : [];

  return {
    id: job.id,
    vehicle_number: job.vehicleNumber.trim().toUpperCase(),
    customer_name: job.customerName.trim(),
    phone_number: job.phoneNumber.trim(),
    vehicle_name: job.vehicleName || '',
    location: job.location || '',
    description: job.description || '',
    services: serviceList,
    price: job.price || '0',
    discount: job.discount || '',
    bill_no: job.billNo || '',
    status: job.status || 'pending',
    created_by: job.createdBy || '',
    created_by_id: job.createdById || '',
    created_at: job.createdAt,
  };
}

export function getAllJobRecords(): JobRecord[] {
  try {
    const jobsData = localStorage.getItem(JOBS_STORAGE_KEY);
    let jobs: JobRecord[] = jobsData ? JSON.parse(jobsData) : [];
    if (!Array.isArray(jobs)) jobs = [];
    const sorted = jobs.sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    const seen = new Set<string>();
    return sorted.filter((job) => {
      if (!job?.id || seen.has(job.id)) return false;
      seen.add(job.id);
      return true;
    });
  } catch (e) {
    console.error('Failed to parse jobs from localStorage:', e);
    return [];
  }
}

export function getJobRecordById(id: string): JobRecord | undefined {
  return getAllJobRecords().find((j) => j.id === id);
}

let pendingJobsSync: Promise<JobRecord[]> | null = null;

// Asynchronously fetch all jobs from Supabase and sync local store (deduplicated while in flight)
export async function syncJobsFromSupabase(): Promise<JobRecord[]> {
  if (pendingJobsSync) return pendingJobsSync;

  pendingJobsSync = (async () => {
    try {
      const { data, error } = await supabase
        .from('jobs')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) {
        console.error('❌ Supabase fetch jobs error:', error.message);
        return getAllJobRecords();
      }

      if (data) {
        const mapped: JobRecord[] = data.map(mapRowToJobRecord);
        localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify(mapped));
        localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(mapped));
        return mapped;
      }
    } catch (err) {
      console.error('❌ Supabase sync jobs exception:', err);
    }
    return getAllJobRecords();
  })();

  try {
    return await pendingJobsSync;
  } finally {
    pendingJobsSync = null;
  }
}

export async function saveJobRecord(
  jobData: Omit<JobRecord, 'id' | 'createdAt'>
): Promise<JobRecord> {
  const isOwner = isOwnerAuthenticated();
  const currentStaff = getCurrentStaff();

  if (!isOwner && (!currentStaff || !currentStaff.active)) {
    throw new Error('Unauthorized: An active authenticated session is required to create job records.');
  }

  // Derive creator strictly from verified session, never trust arbitrary caller parameter
  const sessionCreatorName = isOwner ? 'Owner' : (currentStaff?.staff_name || 'Staff');
  const sessionCreatorId = isOwner ? 'owner' : (currentStaff?.id || 'staff');

  const existingJobs = getAllJobRecords();
  const newJob: JobRecord = {
    ...jobData,
    id: `job_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    createdBy: sessionCreatorName,
    createdById: sessionCreatorId,
    createdAt: new Date().toISOString(),
  };

  const updated = [newJob, ...existingJobs.filter((j) => j.id !== newJob.id)];
  localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify(updated));
  localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(updated));

  // Sync to Supabase
  try {
    let row = mapJobRecordToRow(newJob);
    let { error } = await supabase.from('jobs').insert([row]);
    if (error && error.message && error.message.toLowerCase().includes('description')) {
      const { description, ...rowWithoutDesc } = row;
      const fallback = await supabase.from('jobs').insert([rowWithoutDesc]);
      error = fallback.error;
    }
    if (error) {
      console.error('❌ Supabase insert job error:', error.message);
    }
  } catch (err) {
    console.error('❌ Supabase insert job exception:', err);
  }

  return newJob;
}

export async function updateJobRecord(
  id: string,
  updatedData: Partial<Omit<JobRecord, 'id' | 'createdAt'>>
): Promise<JobRecord | undefined> {
  const isOwner = isOwnerAuthenticated();
  const currentStaff = getCurrentStaff();

  if (!isOwner && (!currentStaff || !currentStaff.active)) {
    throw new Error('Unauthorized: An active authenticated session is required to update job records.');
  }

  const allJobs = getAllJobRecords();
  const target = allJobs.find((j) => j.id === id);
  if (!target) {
    throw new Error('Record not found.');
  }

  // Ownership Check: Only Owner or the Staff member who created the job can modify it
  if (!isOwner && target.createdById && target.createdById !== currentStaff?.id) {
    throw new Error('Forbidden: You do not have permission to modify this record. Only the creator or owner may edit.');
  }

  let targetJob: JobRecord | undefined;

  const updatedJobs = allJobs.map((j) => {
    if (j.id === id) {
      targetJob = {
        ...j,
        ...updatedData,
        // Preserve immutable creator metadata
        createdBy: j.createdBy,
        createdById: j.createdById,
        createdAt: j.createdAt,
      };
      return targetJob;
    }
    return j;
  });

  if (targetJob) {
    localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify(updatedJobs));
    localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(updatedJobs));

    // Update in Supabase without duplicating
    try {
      let row = mapJobRecordToRow(targetJob);
      let { error } = await supabase
        .from('jobs')
        .update(row)
        .eq('id', id);
      if (error && error.message && error.message.toLowerCase().includes('description')) {
        const { description, ...rowWithoutDesc } = row;
        const fallback = await supabase
          .from('jobs')
          .update(rowWithoutDesc)
          .eq('id', id);
        error = fallback.error;
      }
      if (error) {
        console.error('❌ Supabase update job error:', error.message);
      }
    } catch (err) {
      console.error('❌ Supabase update job exception:', err);
    }
  }

  return targetJob;
}

function isMissingDeletedJobsTableError(error: any): boolean {
  if (!error) return false;
  const msg = String(error.message || '').toLowerCase();
  return (
    error.code === 'PGRST205' ||
    error.code === '42P01' ||
    (msg.includes('deleted_jobs') && (msg.includes('not find') || msg.includes('does not exist')))
  );
}

function normalizeDeletedRecord(raw: any): DeletedJobRecord {
  const base = raw?.job_data ? mapRowToJobRecord(raw.job_data) : mapRowToJobRecord(raw);
  const deletedAt = String(raw?.deleted_at || raw?.deletedAt || new Date().toISOString());
  const deletedMs = new Date(deletedAt).getTime();
  const defaultExpiresAt = new Date(
    (Number.isFinite(deletedMs) ? deletedMs : Date.now()) + DELETED_JOB_RETENTION_MS
  ).toISOString();
  const expiresAt = String(raw?.expires_at || raw?.expiresAt || defaultExpiresAt);
  return {
    ...base,
    id: String(raw?.id || base.id),
    deletedAt,
    deletedBy: String(raw?.deleted_by || raw?.deletedBy || 'Owner'),
    expiresAt,
  };
}

export function getDeletedJobRecords(nowMs: number = Date.now()): DeletedJobRecord[] {
  try {
    const raw = localStorage.getItem(DELETED_JOBS_STORAGE_KEY);
    let jobs: DeletedJobRecord[] = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(jobs)) jobs = [];
    return jobs
      .map(normalizeDeletedRecord)
      .filter((j) => j.id && !getRemainingRetention(j.expiresAt, nowMs).expired)
      .sort(
        (a, b) =>
          new Date(b.deletedAt || b.createdAt).getTime() -
          new Date(a.deletedAt || a.createdAt).getTime()
      );
  } catch (e) {
    console.error('Failed to parse deleted jobs from localStorage:', e);
    return [];
  }
}

function saveDeletedJobsCache(jobs: DeletedJobRecord[]): void {
  try {
    localStorage.setItem(DELETED_JOBS_STORAGE_KEY, JSON.stringify(jobs));
  } catch (e) {
    console.error('Failed to save deleted jobs cache:', e);
  }
}

async function persistLegacyDeletedJobsToSupabase(
  jobs: DeletedJobRecord[],
  dbClient: any = supabase
): Promise<void> {
  const { error } = await dbClient
    .from('app_settings')
    .upsert({
      key: DELETED_JOBS_SETTINGS_KEY,
      value: { jobs },
      updated_at: new Date().toISOString(),
    });
  if (error) {
    throw new Error(`Supabase deleted_jobs sync failed: ${error.message}`);
  }
}

async function migrateLegacyDeletedJobsIfPresent(dbClient: any): Promise<void> {
  const { data: legacyData, error: legacyErr } = await dbClient
    .from('app_settings')
    .select('value')
    .eq('key', DELETED_JOBS_SETTINGS_KEY)
    .maybeSingle();

  if (legacyErr) return;
  const legacyList = Array.isArray(legacyData?.value?.jobs) ? legacyData.value.jobs : [];
  if (legacyList.length === 0) return;

  const normalized = legacyList.filter((r: any) => r && r.id).map(normalizeDeletedRecord);
  if (normalized.length === 0) return;

  const rows = normalized.map((rec: DeletedJobRecord) => ({
    id: rec.id,
    job_data: rec,
    deleted_at: rec.deletedAt,
    deleted_by: rec.deletedBy || 'Owner',
    expires_at: rec.expiresAt,
  }));

  const { error: upsertErr } = await dbClient
    .from(DELETED_JOBS_TABLE)
    .upsert(rows, { onConflict: 'id' });

  if (upsertErr) {
    console.warn('⚠️ Legacy deleted_jobs migration upsert warning:', upsertErr.message);
    return;
  }

  // Verify every migrated ID exists in dedicated deleted_jobs table before clearing legacy storage
  const migratedIds = normalized.map((r: DeletedJobRecord) => r.id);
  const { data: verifiedRows, error: verifyErr } = await dbClient
    .from(DELETED_JOBS_TABLE)
    .select('id')
    .in('id', migratedIds);

  if (!verifyErr && Array.isArray(verifiedRows) && verifiedRows.length >= migratedIds.length) {
    await dbClient
      .from('app_settings')
      .upsert({
        key: DELETED_JOBS_SETTINGS_KEY,
        value: { jobs: [], migrated_to_table_at: new Date().toISOString() },
        updated_at: new Date().toISOString(),
      });
  }
}

let pendingDeletedJobsSync: Promise<DeletedJobRecord[]> | null = null;
let lastAutoExpiredPurgedCount = 0;

export function consumeAutoExpiredDeletedCount(): number {
  const count = lastAutoExpiredPurgedCount;
  lastAutoExpiredPurgedCount = 0;
  return count;
}

export async function syncDeletedJobsFromSupabase(
  dbClient: any = supabase,
  nowMsOverride?: number
): Promise<DeletedJobRecord[]> {
  if (pendingDeletedJobsSync && nowMsOverride === undefined) return pendingDeletedJobsSync;

  const runSync = async () => {
    const nowMs = typeof nowMsOverride === 'number' ? nowMsOverride : Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (dbClient === supabase) {
      if (!isOwnerAuthenticated()) {
        return [];
      }
      await ensureOwnerSupabaseJwt(dbClient);
    }

    try {
      // 1. Try dedicated deleted_jobs table
      const { data: tableData, error: tableError } = await dbClient
        .from(DELETED_JOBS_TABLE)
        .select('id, job_data, deleted_at, deleted_by, expires_at')
        .order('deleted_at', { ascending: false });

      if (!tableError) {
        // Safely migrate any legacy app_settings records if present
        await migrateLegacyDeletedJobsIfPresent(dbClient).catch(() => {});

        // Re-fetch after migration if legacy had items, or map current rows
        const { data: freshData } = await dbClient
          .from(DELETED_JOBS_TABLE)
          .select('id, job_data, deleted_at, deleted_by, expires_at')
          .order('deleted_at', { ascending: false });

        const allRows = Array.isArray(freshData) ? freshData : Array.isArray(tableData) ? tableData : [];
        const mappedAll: DeletedJobRecord[] = allRows.filter((r: any) => r && r.id).map(normalizeDeletedRecord);

        // Idempotent cleanup of expired records from deleted_jobs (never touches jobs)
        const expiredIds = mappedAll
          .filter((r) => getRemainingRetention(r.expiresAt, nowMs).expired)
          .map((r) => r.id);
        if (expiredIds.length > 0) {
          try {
            await dbClient
              .from(DELETED_JOBS_TABLE)
              .delete()
              .lte('expires_at', nowIso);
            lastAutoExpiredPurgedCount += expiredIds.length;
          } catch {
            // ignore transient cleanup failure during read sync
          }
        }

        const activeDeleted = mappedAll.filter((r) => !getRemainingRetention(r.expiresAt, nowMs).expired);
        saveDeletedJobsCache(activeDeleted);
        return activeDeleted;
      }

      if (!isMissingDeletedJobsTableError(tableError)) {
        console.error('❌ Supabase fetch deleted_jobs error:', tableError.message);
        return getDeletedJobRecords(nowMs);
      }

      // 2. Fallback to app_settings if deleted_jobs SQL migration has not been applied yet
      const { data, error } = await dbClient
        .from('app_settings')
        .select('value')
        .eq('key', DELETED_JOBS_SETTINGS_KEY)
        .maybeSingle();

      if (error) {
        console.error('❌ Supabase fetch legacy deleted_jobs error:', error.message);
        return getDeletedJobRecords(nowMs);
      }

      if (data?.value?.jobs && Array.isArray(data.value.jobs)) {
        const allMapped: DeletedJobRecord[] = data.value.jobs
          .filter((r: any) => r && r.id)
          .map(normalizeDeletedRecord);
        const validMapped = allMapped.filter((r) => !getRemainingRetention(r.expiresAt, nowMs).expired);
        if (validMapped.length !== allMapped.length) {
          await persistLegacyDeletedJobsToSupabase(validMapped, dbClient).catch(() => {});
          lastAutoExpiredPurgedCount += allMapped.length - validMapped.length;
        }
        saveDeletedJobsCache(validMapped);
        return validMapped;
      }
    } catch (err) {
      console.error('❌ Supabase sync deleted_jobs exception:', err);
    }
    return getDeletedJobRecords(nowMs);
  };

  if (nowMsOverride !== undefined) {
    return runSync();
  }

  pendingDeletedJobsSync = runSync();
  try {
    return await pendingDeletedJobsSync;
  } finally {
    pendingDeletedJobsSync = null;
  }
}

export async function deleteJobRecord(
  id: string,
  options?: { dbClient?: any; checkOwner?: () => boolean; nowMs?: number }
): Promise<DeletedJobRecord> {
  const isOwner = options?.checkOwner ? options.checkOwner() : isOwnerAuthenticated();
  if (!isOwner) {
    throw new Error('Forbidden: Only an authenticated Owner can delete job records.');
  }

  const dbClient = options?.dbClient || supabase;
  await ensureOwnerSupabaseJwt(dbClient);
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (!cleanId) {
    throw new Error('Invalid vehicle record ID.');
  }

  const allJobs = getAllJobRecords();
  const target = allJobs.find((j) => j.id === cleanId);
  if (!target) {
    throw new Error('Record not found.');
  }

  const nowMs = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const deletedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + DELETED_JOB_RETENTION_MS).toISOString();

  const deletedEntry: DeletedJobRecord = {
    ...target,
    deletedAt,
    deletedBy: 'Owner',
    expiresAt,
  };

  // 1. Move to persistent deleted_jobs storage FIRST so record is never lost
  let usedDedicatedTable = false;
  let existingLegacyDeleted: DeletedJobRecord[] = [];

  const { error: tableUpsertErr } = await dbClient
    .from(DELETED_JOBS_TABLE)
    .upsert(
      [
        {
          id: deletedEntry.id,
          job_data: target,
          deleted_at: deletedAt,
          deleted_by: 'Owner',
          expires_at: expiresAt,
        },
      ],
      { onConflict: 'id' }
    );

  if (!tableUpsertErr) {
    usedDedicatedTable = true;
    const nextCache = [deletedEntry, ...getDeletedJobRecords(nowMs).filter((d) => d.id !== cleanId)];
    saveDeletedJobsCache(nextCache);
  } else if (isMissingDeletedJobsTableError(tableUpsertErr)) {
    existingLegacyDeleted = await syncDeletedJobsFromSupabase(dbClient, nowMs);
    const nextDeleted = [deletedEntry, ...existingLegacyDeleted.filter((d) => d.id !== cleanId)];
    await persistLegacyDeletedJobsToSupabase(nextDeleted, dbClient);
    saveDeletedJobsCache(nextDeleted);
  } else {
    throw new Error(`Unable to back up deleted vehicle record: ${tableUpsertErr.message}`);
  }

  // 2. Remove from active Supabase jobs table
  const { data, error } = await dbClient
    .from('jobs')
    .delete()
    .eq('id', cleanId)
    .select('id');

  if (error || !data || data.length !== 1) {
    // Roll back deleted_jobs entry if active row could not be deleted
    if (usedDedicatedTable) {
      try {
        await dbClient.from(DELETED_JOBS_TABLE).delete().eq('id', cleanId);
      } catch {
        // ignore rollback error
      }
      saveDeletedJobsCache(getDeletedJobRecords(nowMs).filter((d) => d.id !== cleanId));
    } else {
      try {
        await persistLegacyDeletedJobsToSupabase(existingLegacyDeleted, dbClient);
      } catch {
        // ignore rollback error
      }
      saveDeletedJobsCache(existingLegacyDeleted);
    }
    if (error) {
      console.error('❌ Supabase delete job error:', error.message);
      throw new Error(`Unable to delete vehicle record: ${error.message}`);
    }
    throw new Error('Unable to delete vehicle record: the selected record was not found or could not be deleted.');
  }

  const jobs = allJobs.filter((j) => j.id !== cleanId);
  localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify(jobs));
  localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(jobs));
  return deletedEntry;
}

export async function restoreJobRecord(
  jobOrId: JobRecord | string,
  options?: { dbClient?: any; checkOwner?: () => boolean; nowMs?: number }
): Promise<JobRecord> {
  const isOwner = options?.checkOwner ? options.checkOwner() : isOwnerAuthenticated();
  if (!isOwner) {
    throw new Error('Forbidden: Only an authenticated Owner can restore job records.');
  }

  const dbClient = options?.dbClient || supabase;
  await ensureOwnerSupabaseJwt(dbClient);
  const nowMs = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const targetId = typeof jobOrId === 'string' ? jobOrId.trim() : String(jobOrId?.id || '').trim();
  if (!targetId) {
    throw new Error('Invalid vehicle record ID.');
  }

  // Fetch directly from deleted_jobs table (including expired check) before falling back
  let deletedMatch: DeletedJobRecord | undefined;
  let usedDedicatedTable = false;

  const { data: tableRow, error: tableLookupErr } = await dbClient
    .from(DELETED_JOBS_TABLE)
    .select('id, job_data, deleted_at, deleted_by, expires_at')
    .eq('id', targetId)
    .maybeSingle();

  if (!tableLookupErr) {
    usedDedicatedTable = true;
    if (tableRow) {
      deletedMatch = normalizeDeletedRecord(tableRow);
    }
  } else if (!isMissingDeletedJobsTableError(tableLookupErr)) {
    throw new Error(`Unable to verify deleted vehicle record: ${tableLookupErr.message}`);
  }

  if (!deletedMatch) {
    const legacyList = await syncDeletedJobsFromSupabase(dbClient, nowMs);
    deletedMatch = legacyList.find((d) => d.id === targetId);
  }

  if (deletedMatch && getRemainingRetention(deletedMatch.expiresAt, nowMs).expired) {
    throw new Error('Cannot restore: 7-day retention period has expired for this vehicle.');
  }

  const activeJobs = getAllJobRecords();
  const activeMatch = activeJobs.find((j) => j.id === targetId);

  // Idempotent guard: if already restored to active list and not in deleted list, return cleanly
  if (activeMatch && !deletedMatch) {
    return activeMatch;
  }

  const sourceRecord: JobRecord | undefined = deletedMatch
    ? {
        id: deletedMatch.id,
        vehicleNumber: deletedMatch.vehicleNumber,
        customerName: deletedMatch.customerName,
        phoneNumber: deletedMatch.phoneNumber,
        vehicleName: deletedMatch.vehicleName,
        location: deletedMatch.location,
        description: deletedMatch.description,
        services: deletedMatch.services,
        service: deletedMatch.service,
        price: deletedMatch.price,
        discount: deletedMatch.discount,
        email: deletedMatch.email,
        address: deletedMatch.address,
        billNo: deletedMatch.billNo,
        status: deletedMatch.status,
        createdBy: deletedMatch.createdBy,
        createdById: deletedMatch.createdById,
        createdAt: deletedMatch.createdAt,
      }
    : typeof jobOrId === 'object' && jobOrId?.id
    ? jobOrId
    : undefined;

  if (!sourceRecord) {
    throw new Error('Deleted vehicle record not found.');
  }

  let row = mapJobRecordToRow(sourceRecord);
  let { data, error } = await dbClient
    .from('jobs')
    .upsert([row], { onConflict: 'id' })
    .select('id')
    .single();

  if (error && error.message && error.message.toLowerCase().includes('description')) {
    const { description, ...rowWithoutDesc } = row;
    const fallback = await dbClient
      .from('jobs')
      .upsert([rowWithoutDesc], { onConflict: 'id' })
      .select('id')
      .single();
    data = fallback.data;
    error = fallback.error;
  }

  if (error) {
    console.error('❌ Supabase restore job error:', error.message);
    throw new Error(`Unable to restore vehicle record: ${error.message}`);
  }

  if (!data?.id) {
    throw new Error('Unable to restore vehicle record.');
  }

  // Remove backup ONLY after active jobs restore succeeded
  if (usedDedicatedTable) {
    await dbClient.from(DELETED_JOBS_TABLE).delete().eq('id', targetId);
  } else {
    const remainingDeleted = getDeletedJobRecords(nowMs).filter((d) => d.id !== targetId);
    await persistLegacyDeletedJobsToSupabase(remainingDeleted, dbClient);
  }
  saveDeletedJobsCache(getDeletedJobRecords(nowMs).filter((d) => d.id !== targetId));

  // Restore into active local cache without duplicating
  const nextActive = [sourceRecord, ...activeJobs.filter((existingJob) => existingJob.id !== targetId)].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify(nextActive));
  localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(nextActive));

  return sourceRecord;
}

export async function permanentlyDeleteDeletedJobRecord(
  id: string,
  options?: { dbClient?: any; checkOwner?: () => boolean; nowMs?: number }
): Promise<void> {
  const isOwner = options?.checkOwner ? options.checkOwner() : isOwnerAuthenticated();
  if (!isOwner) {
    throw new Error('Forbidden: Only an authenticated Owner can permanently delete vehicle records.');
  }

  const dbClient = options?.dbClient || supabase;
  await ensureOwnerSupabaseJwt(dbClient);
  const nowMs = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (!cleanId) {
    throw new Error('Invalid deleted vehicle record ID.');
  }

  // Strictly operates ONLY on deleted_jobs (never touches active jobs)
  const { data, error } = await dbClient
    .from(DELETED_JOBS_TABLE)
    .delete()
    .eq('id', cleanId)
    .select('id');

  if (!error) {
    if (!data || data.length === 0) {
      throw new Error('Deleted vehicle record not found.');
    }
    saveDeletedJobsCache(getDeletedJobRecords(nowMs).filter((d) => d.id !== cleanId));
    return;
  }

  if (!isMissingDeletedJobsTableError(error)) {
    throw new Error(`Unable to permanently delete record: ${error.message}`);
  }

  const current = await syncDeletedJobsFromSupabase(dbClient, nowMs);
  if (!current.some((d) => d.id === cleanId)) {
    throw new Error('Deleted vehicle record not found.');
  }
  const remaining = current.filter((d) => d.id !== cleanId);
  await persistLegacyDeletedJobsToSupabase(remaining, dbClient);
  saveDeletedJobsCache(remaining);
}

export async function deleteAllDeletedJobRecords(
  options?: { dbClient?: any; checkOwner?: () => boolean; nowMs?: number }
): Promise<{ deletedCount: number; failedCount: number; remaining: DeletedJobRecord[] }> {
  const isOwner = options?.checkOwner ? options.checkOwner() : isOwnerAuthenticated();
  if (!isOwner) {
    throw new Error('Forbidden: Only an authenticated Owner can delete all deleted vehicle records.');
  }

  const dbClient = options?.dbClient || supabase;
  await ensureOwnerSupabaseJwt(dbClient);
  const nowMs = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const currentDeleted = await syncDeletedJobsFromSupabase(dbClient, nowMs);

  if (currentDeleted.length === 0) {
    return { deletedCount: 0, failedCount: 0, remaining: [] };
  }

  // Try dedicated table batch delete first (strictly on deleted_jobs, never touches jobs)
  const ids = currentDeleted.map((d) => d.id);
  const { error: batchErr } = await dbClient
    .from(DELETED_JOBS_TABLE)
    .delete()
    .in('id', ids);

  if (!batchErr) {
    saveDeletedJobsCache([]);
    return { deletedCount: ids.length, failedCount: 0, remaining: [] };
  }

  if (!isMissingDeletedJobsTableError(batchErr)) {
    // Handle partial failures safely by deleting record-by-record
    let deletedCount = 0;
    const remaining: DeletedJobRecord[] = [];
    for (const item of currentDeleted) {
      const { error: rowErr } = await dbClient
        .from(DELETED_JOBS_TABLE)
        .delete()
        .eq('id', item.id);
      if (rowErr) {
        remaining.push(item);
      } else {
        deletedCount++;
      }
    }
    saveDeletedJobsCache(remaining);
    return { deletedCount, failedCount: remaining.length, remaining };
  }

  // Fallback for legacy app_settings storage
  await persistLegacyDeletedJobsToSupabase([], dbClient);
  saveDeletedJobsCache([]);
  return { deletedCount: ids.length, failedCount: 0, remaining: [] };
}

export async function permanentlyDeleteSelectedDeletedJobRecords(
  ids: string[],
  options?: { dbClient?: any; checkOwner?: () => boolean; nowMs?: number }
): Promise<{ deletedCount: number; failedCount: number; remaining: DeletedJobRecord[] }> {
  const isOwner = options?.checkOwner ? options.checkOwner() : isOwnerAuthenticated();
  if (!isOwner) {
    throw new Error('Forbidden: Only an authenticated Owner can permanently delete selected vehicle records.');
  }

  const cleanIds = Array.from(
    new Set(
      (Array.isArray(ids) ? ids : [])
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean)
    )
  );
  const dbClient = options?.dbClient || supabase;
  await ensureOwnerSupabaseJwt(dbClient);
  const nowMs = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const currentDeleted = await syncDeletedJobsFromSupabase(dbClient, nowMs);

  if (cleanIds.length === 0) {
    return { deletedCount: 0, failedCount: 0, remaining: currentDeleted };
  }

  const targetSet = new Set(cleanIds);
  const targets = currentDeleted.filter((d) => targetSet.has(d.id));
  const preserved = currentDeleted.filter((d) => !targetSet.has(d.id));
  const targetIds = targets.map((d) => d.id);

  if (targetIds.length === 0) {
    return { deletedCount: 0, failedCount: 0, remaining: currentDeleted };
  }

  // Strictly operates ONLY on deleted_jobs (never touches active jobs)
  const { error: batchErr } = await dbClient
    .from(DELETED_JOBS_TABLE)
    .delete()
    .in('id', targetIds);

  if (!batchErr) {
    saveDeletedJobsCache(preserved);
    return { deletedCount: targetIds.length, failedCount: 0, remaining: preserved };
  }

  if (!isMissingDeletedJobsTableError(batchErr)) {
    let deletedCount = 0;
    const failedTargets: DeletedJobRecord[] = [];
    for (const item of targets) {
      const { error: rowErr } = await dbClient
        .from(DELETED_JOBS_TABLE)
        .delete()
        .eq('id', item.id);
      if (rowErr) {
        failedTargets.push(item);
      } else {
        deletedCount++;
      }
    }
    const remaining = [...preserved, ...failedTargets];
    saveDeletedJobsCache(remaining);
    return { deletedCount, failedCount: failedTargets.length, remaining };
  }

  await persistLegacyDeletedJobsToSupabase(preserved, dbClient);
  saveDeletedJobsCache(preserved);
  return { deletedCount: targetIds.length, failedCount: 0, remaining: preserved };
}

/**
 * Helper to get calendar date key in India timezone ("YYYY-MM-DD")
 */
export function getISTDateKey(dateInput?: string | number | Date): string {
  try {
    const d = dateInput ? new Date(dateInput) : new Date();
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  } catch {
    return '';
  }
}

/**
 * Format a timestamp strictly as DD/MM/YYYY in India timezone (Asia/Kolkata)
 */
export function formatNumericDateIST(dateInput?: string | number | Date): string {
  try {
    if (!dateInput) return '-';
    const d = new Date(dateInput);
    if (isNaN(d.getTime())) return typeof dateInput === 'string' ? dateInput : '-';
    return d.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      timeZone: 'Asia/Kolkata',
    });
  } catch {
    return typeof dateInput === 'string' ? dateInput : '-';
  }
}

export function getTodaysJobRecords(): JobRecord[] {
  const allJobs = getAllJobRecords();
  const currentTodayIST = getISTDateKey(new Date());

  return allJobs.filter((job) => {
    if (!job.createdAt) return false;
    const jobIST = getISTDateKey(job.createdAt);
    return jobIST === currentTodayIST;
  });
}
export function normalizeVehicleNumber(vehicleNumber: string): string {
  return (vehicleNumber || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

export async function lookupVehicleHistory(vehicleNumber: string): Promise<JobRecord | null> {
  const normalizedSearch = normalizeVehicleNumber(vehicleNumber);
  if (!normalizedSearch || normalizedSearch.length < 4) return null;

  try {
    // 1. Search local cached/saved job records first
    const allLocalJobs = getAllJobRecords();
    const localMatches = allLocalJobs.filter(
      (job) => normalizeVehicleNumber(job.vehicleNumber) === normalizedSearch
    );

    // 2. Query Supabase for matching records
    let supabaseMatches: JobRecord[] = [];
    try {
      const searchPattern = '%' + normalizedSearch.toLowerCase().split('').join('%') + '%';
      const { data, error } = await supabase
        .from('jobs')
        .select('*')
        .ilike('vehicle_number', searchPattern)
        .order('created_at', { ascending: false })
        .limit(50);

      if (!error && data && data.length > 0) {
        supabaseMatches = data
          .map(mapRowToJobRecord)
          .filter((job) => normalizeVehicleNumber(job.vehicleNumber) === normalizedSearch);
      }
    } catch (e) {
      console.warn('Supabase vehicle lookup query failed, falling back to local records:', e);
    }

    // 3. Merge and deduplicate by job ID, ordered newest first
    const mergedMap = new Map<string, JobRecord>();
    supabaseMatches.forEach((j) => mergedMap.set(j.id, j));
    localMatches.forEach((j) => mergedMap.set(j.id, j));

    const allMatches = Array.from(mergedMap.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    if (allMatches.length === 0) return null;

    // The most recent overall job record (provides customerName, phoneNumber, vehicleName, location)
    const latestJob = allMatches[0];

    // Find the most recent job that contains a saved description
    const jobWithDesc = allMatches.find(
      (j) => typeof j.description === 'string' && j.description.trim().length > 0
    );

    return {
      ...latestJob,
      description: jobWithDesc?.description ? jobWithDesc.description.trim() : '',
    };
  } catch (err) {
    console.error('Vehicle lookup error:', err);
  }

  return null;
}
