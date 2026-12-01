import assert from 'node:assert/strict';
import { runDeletedJobsCleanup } from './cleanupExpiredDeletedJobs.mjs';

export async function runVehicleRestoreTests(draftStorage) {
  const {
    JOBS_STORAGE_KEY,
    DRAFTS_STORAGE_KEY,
    DELETED_JOBS_STORAGE_KEY,
    DELETED_JOB_RETENTION_MS,
    getAllJobRecords,
    getDeletedJobRecords,
    getRemainingRetention,
    deleteJobRecord,
    restoreJobRecord,
    permanentlyDeleteDeletedJobRecord,
    permanentlyDeleteSelectedDeletedJobRecords,
    deleteAllDeletedJobRecords,
    syncDeletedJobsFromSupabase,
    consumeAutoExpiredDeletedCount,
    syncJobsFromSupabase,
    mapJobRecordToRow,
  } = draftStorage;

  const storageMap = new Map();
  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
    clear: () => storageMap.clear(),
  };

  function createSupabaseMock(initialJobs, { hasDeletedJobsTable = true } = {}) {
    const jobsTable = new Map();
    for (const j of initialJobs) jobsTable.set(j.id, mapJobRecordToRow(j));
    const deletedJobsTable = new Map();
    const appSettings = new Map();
    let failJobsDeleteForId = null;
    let failDeletedBatchDelete = false;
    let failDeletedSingleDeleteForId = null;

    const missingTableError = {
      code: 'PGRST205',
      message: "Could not find the table 'public.deleted_jobs' in the schema cache",
    };

    return {
      _jobsTable: jobsTable,
      _deletedJobsTable: deletedJobsTable,
      _appSettings: appSettings,
      setFailJobsDeleteForId(id) {
        failJobsDeleteForId = id;
      },
      setFailDeletedBatchDelete(flag) {
        failDeletedBatchDelete = flag;
      },
      setFailDeletedSingleDeleteForId(id) {
        failDeletedSingleDeleteForId = id;
      },
      from(table) {
        let op = 'select';
        let eqKey = null;
        let eqVal = null;
        let inKey = null;
        let inVals = null;
        let lteKey = null;
        let lteVal = null;
        let upsertPayload = null;

        const builder = {
          select() {
            return builder;
          },
          order() {
            return builder;
          },
          delete() {
            op = 'delete';
            return builder;
          },
          upsert(payload) {
            op = 'upsert';
            upsertPayload = payload;
            if (table === 'deleted_jobs' && !hasDeletedJobsTable) {
              return Promise.resolve({ data: null, error: missingTableError });
            }
            if (table === 'app_settings' && payload?.key) {
              appSettings.set(payload.key, payload.value);
              return Promise.resolve({ data: [payload], error: null });
            }
            if (table === 'deleted_jobs' && Array.isArray(payload)) {
              for (const row of payload) {
                deletedJobsTable.set(row.id, { ...row });
              }
              return Promise.resolve({ data: payload, error: null });
            }
            if (table === 'jobs' && Array.isArray(payload)) {
              for (const row of payload) {
                jobsTable.set(row.id, { ...row });
              }
              return builder;
            }
            return builder;
          },
          eq(col, val) {
            eqKey = col;
            eqVal = val;
            return builder;
          },
          in(col, vals) {
            inKey = col;
            inVals = vals;
            return builder;
          },
          lte(col, val) {
            lteKey = col;
            lteVal = val;
            return builder;
          },
          maybeSingle() {
            if (table === 'deleted_jobs' && !hasDeletedJobsTable) {
              return Promise.resolve({ data: null, error: missingTableError });
            }
            if (table === 'app_settings' && eqKey === 'key') {
              const val = appSettings.get(eqVal);
              return Promise.resolve({ data: val !== undefined ? { value: val } : null, error: null });
            }
            if (table === 'deleted_jobs' && eqKey === 'id') {
              const row = deletedJobsTable.get(eqVal) || null;
              return Promise.resolve({ data: row, error: null });
            }
            return Promise.resolve({ data: null, error: null });
          },
          single() {
            if (op === 'upsert' && table === 'jobs' && Array.isArray(upsertPayload) && upsertPayload[0]) {
              return Promise.resolve({ data: { id: upsertPayload[0].id }, error: null });
            }
            return Promise.resolve({ data: null, error: null });
          },
          then(resolve) {
            if (table === 'deleted_jobs' && !hasDeletedJobsTable) {
              return resolve({ data: null, error: missingTableError });
            }
            if (op === 'select' && table === 'jobs') {
              return resolve({ data: Array.from(jobsTable.values()), error: null });
            }
            if (op === 'select' && table === 'deleted_jobs') {
              let rows = Array.from(deletedJobsTable.values());
              if (inKey === 'id' && Array.isArray(inVals)) {
                rows = rows.filter((r) => inVals.includes(r.id));
              }
              return resolve({ data: rows, error: null });
            }
            if (op === 'delete' && table === 'jobs' && eqKey === 'id') {
              if (failJobsDeleteForId === eqVal) {
                return resolve({ data: null, error: { message: 'Injected jobs delete failure' } });
              }
              const existed = jobsTable.has(eqVal);
              if (existed) {
                jobsTable.delete(eqVal);
                return resolve({ data: [{ id: eqVal }], error: null });
              }
              return resolve({ data: [], error: null });
            }
            if (op === 'delete' && table === 'deleted_jobs') {
              if (inKey === 'id' && Array.isArray(inVals)) {
                if (failDeletedBatchDelete) {
                  return resolve({ data: null, error: { message: 'Injected batch delete failure' } });
                }
                const removed = [];
                for (const id of inVals) {
                  if (deletedJobsTable.delete(id)) removed.push({ id });
                }
                return resolve({ data: removed, error: null });
              }
              if (eqKey === 'id') {
                if (failDeletedSingleDeleteForId === eqVal) {
                  return resolve({ data: null, error: { message: 'Injected single delete failure' } });
                }
                const existed = deletedJobsTable.has(eqVal);
                if (existed) {
                  deletedJobsTable.delete(eqVal);
                  return resolve({ data: [{ id: eqVal }], error: null });
                }
                return resolve({ data: [], error: null });
              }
              if (lteKey === 'expires_at') {
                const cutoffMs = new Date(lteVal).getTime();
                const removed = [];
                for (const [id, row] of Array.from(deletedJobsTable.entries())) {
                  if (new Date(row.expires_at).getTime() <= cutoffMs) {
                    deletedJobsTable.delete(id);
                    removed.push({ id });
                  }
                }
                return resolve({ data: removed, error: null });
              }
            }
            return resolve({ data: [], error: null });
          },
        };
        return builder;
      },
    };
  }

  console.log('===============================================================');
  console.log('🧪 7-DAY DELETED VEHICLES RETENTION & MANAGEMENT TEST SUITE');
  console.log('===============================================================');

  const baseNow = new Date('2026-12-01T10:00:00.000Z').getTime();
  const activeKeepJob = {
    id: 'job_active_keep',
    vehicleNumber: 'AP39ZZ9999',
    customerName: 'Active Owner',
    phoneNumber: '9000000001',
    vehicleName: 'Tata Nexon',
    location: 'Chittoor',
    services: ['Full wash'],
    service: 'Full wash',
    price: '800',
    createdAt: '2026-12-01T01:00:00.000Z',
  };
  const targetJob = {
    id: 'job_restore_1',
    vehicleNumber: 'AP39AB1234',
    customerName: 'Ramesh Kumar',
    phoneNumber: '9876543210',
    vehicleName: 'Hyundai Creta',
    location: 'Chittoor',
    description: 'Interior + Ceramic',
    services: ['Full wash', 'Interior cleaning'],
    service: 'Full wash, Interior cleaning',
    price: '1499',
    discount: '100',
    billNo: 'GG-101',
    status: 'pending',
    createdBy: 'Owner',
    createdById: 'owner',
    createdAt: '2026-12-01T04:00:00.000Z',
  };

  localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify([activeKeepJob, targetJob]));
  localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify([activeKeepJob, targetJob]));
  const db = createSupabaseMock([activeKeepJob, targetJob], { hasDeletedJobsTable: true });
  const ownerOk = () => true;
  const nonOwner = () => false;

  // 1-3. Delete moves to deleted_jobs with exact 7-day expiry
  const deleted = await deleteJobRecord(targetJob.id, { dbClient: db, checkOwner: ownerOk, nowMs: baseNow });
  assert.equal(deleted.id, targetJob.id);
  assert.equal(new Date(deleted.expiresAt).getTime() - new Date(deleted.deletedAt).getTime(), DELETED_JOB_RETENTION_MS);
  assert.equal(getRemainingRetention(deleted.expiresAt, baseNow).remainingDays, 7);
  assert.equal(db._deletedJobsTable.size, 1);
  assert.equal(db._jobsTable.size, 1);
  assert.ok(db._jobsTable.has(activeKeepJob.id));
  console.log('  ✅ Scenarios 1-3: Soft delete stores in deleted_jobs with 7-day expiry; active jobs preserved.');

  // 4-5. Restore + refresh persistence
  const restored = await restoreJobRecord(targetJob.id, { dbClient: db, checkOwner: ownerOk, nowMs: baseNow + 3600_000 });
  assert.equal(restored.price, '1499');
  assert.equal(restored.discount, '100');
  assert.equal(db._deletedJobsTable.size, 0);
  assert.equal(db._jobsTable.size, 2);
  // Repeated restore is idempotent
  await restoreJobRecord(targetJob.id, { dbClient: db, checkOwner: ownerOk, nowMs: baseNow + 3600_000 });
  assert.equal(db._jobsTable.size, 2);
  console.log('  ✅ Scenarios 4-5: Restore preserves pricing/ID, persists, and repeated restore is idempotent.');

  // 6. Individual permanent delete never affects active jobs
  await deleteJobRecord(targetJob.id, { dbClient: db, checkOwner: ownerOk, nowMs: baseNow });
  await permanentlyDeleteDeletedJobRecord(targetJob.id, { dbClient: db, checkOwner: ownerOk, nowMs: baseNow });
  assert.equal(db._deletedJobsTable.size, 0);
  assert.equal(db._jobsTable.size, 1);
  assert.ok(db._jobsTable.has(activeKeepJob.id));
  console.log('  ✅ Scenario 6: Permanent delete removes only deleted record; active jobs untouched.');

  // 7-8. Delete All + active jobs untouched
  const extra1 = { ...targetJob, id: 'job_del_a', vehicleNumber: 'AP39AA1111' };
  const extra2 = { ...targetJob, id: 'job_del_b', vehicleNumber: 'AP39BB2222' };
  localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify([activeKeepJob, extra1, extra2]));
  db._jobsTable.set(extra1.id, mapJobRecordToRow(extra1));
  db._jobsTable.set(extra2.id, mapJobRecordToRow(extra2));
  await deleteJobRecord(extra1.id, { dbClient: db, checkOwner: ownerOk, nowMs: baseNow });
  await deleteJobRecord(extra2.id, { dbClient: db, checkOwner: ownerOk, nowMs: baseNow });
  const delAllRes = await deleteAllDeletedJobRecords({ dbClient: db, checkOwner: ownerOk, nowMs: baseNow });
  assert.equal(delAllRes.deletedCount, 2);
  assert.equal(delAllRes.failedCount, 0);
  assert.equal(db._deletedJobsTable.size, 0);
  assert.equal(db._jobsTable.size, 1);
  assert.ok(db._jobsTable.has(activeKeepJob.id));
  console.log('  ✅ Scenarios 7-8: Delete All clears only deleted_jobs; active jobs untouched.');

  // 9. Automatic cleanup & expired restore block
  const expiredRow = {
    id: 'job_expired_1',
    job_data: { ...targetJob, id: 'job_expired_1' },
    deleted_at: new Date(baseNow - 8 * 24 * 60 * 60 * 1000).toISOString(),
    deleted_by: 'Owner',
    expires_at: new Date(baseNow - 1 * 24 * 60 * 60 * 1000).toISOString(),
  };
  const validRow = {
    id: 'job_valid_1',
    job_data: { ...targetJob, id: 'job_valid_1' },
    deleted_at: new Date(baseNow - 2 * 24 * 60 * 60 * 1000).toISOString(),
    deleted_by: 'Owner',
    expires_at: new Date(baseNow + 5 * 24 * 60 * 60 * 1000).toISOString(),
  };
  db._deletedJobsTable.set(expiredRow.id, expiredRow);
  db._deletedJobsTable.set(validRow.id, validRow);
  await assert.rejects(
    () => restoreJobRecord(expiredRow.id, { dbClient: db, checkOwner: ownerOk, nowMs: baseNow }),
    /expired/
  );
  const cleanupRes = await runDeletedJobsCleanup(db, baseNow);
  assert.equal(cleanupRes.removedCount, 1);
  assert.equal(db._deletedJobsTable.has(expiredRow.id), false);
  assert.equal(db._deletedJobsTable.has(validRow.id), true);
  assert.equal(db._jobsTable.size, 1);
  // Idempotent second cleanup run
  const cleanupRes2 = await runDeletedJobsCleanup(db, baseNow);
  assert.equal(cleanupRes2.removedCount, 0);
  console.log('  ✅ Scenario 9: Automatic cleanup removes expired records idempotently & blocks expired restore.');

  // 10. Unauthorized access blocked
  await assert.rejects(() => deleteJobRecord(activeKeepJob.id, { dbClient: db, checkOwner: nonOwner }), /Forbidden/);
  await assert.rejects(() => restoreJobRecord(validRow.id, { dbClient: db, checkOwner: nonOwner }), /Forbidden/);
  await assert.rejects(() => permanentlyDeleteDeletedJobRecord(validRow.id, { dbClient: db, checkOwner: nonOwner }), /Forbidden/);
  await assert.rejects(() => deleteAllDeletedJobRecords({ dbClient: db, checkOwner: nonOwner }), /Forbidden/);
  console.log('  ✅ Scenario 10: Unauthorized delete, restore, permanent delete, and Delete All blocked.');

  // 11. Database failures & partial failures
  db.setFailJobsDeleteForId(activeKeepJob.id);
  await assert.rejects(
    () => deleteJobRecord(activeKeepJob.id, { dbClient: db, checkOwner: ownerOk, nowMs: baseNow }),
    /Injected jobs delete failure/
  );
  assert.equal(db._deletedJobsTable.has(activeKeepJob.id), false); // rolled back cleanly
  db.setFailJobsDeleteForId(null);

  db._deletedJobsTable.set('job_partial_a', { ...validRow, id: 'job_partial_a' });
  db._deletedJobsTable.set('job_partial_b', { ...validRow, id: 'job_partial_b' });
  db.setFailDeletedBatchDelete(true);
  db.setFailDeletedSingleDeleteForId('job_partial_b');
  const partialRes = await deleteAllDeletedJobRecords({ dbClient: db, checkOwner: ownerOk, nowMs: baseNow });
  assert.equal(partialRes.failedCount, 1);
  assert.equal(partialRes.remaining.length, 1);
  assert.equal(partialRes.remaining[0].id, 'job_partial_b');
  db.setFailDeletedBatchDelete(false);
  db.setFailDeletedSingleDeleteForId(null);
  console.log('  ✅ Scenario 11: DB rollback and Delete All partial failure handling verified.');

  // 12. Migration of legacy app_settings deleted_jobs into dedicated deleted_jobs table
  db._deletedJobsTable.clear();
  const legacyItem = {
    ...targetJob,
    id: 'job_legacy_migrated',
    deletedAt: new Date(baseNow - 24 * 60 * 60 * 1000).toISOString(),
    expiresAt: new Date(baseNow + 6 * 24 * 60 * 60 * 1000).toISOString(),
  };
  db._appSettings.set('deleted_jobs', { jobs: [legacyItem] });
  const migratedList = await syncDeletedJobsFromSupabase(db, baseNow);
  assert.equal(migratedList.length, 1);
  assert.equal(migratedList[0].id, 'job_legacy_migrated');
  assert.equal(db._deletedJobsTable.has('job_legacy_migrated'), true);
  assert.equal(db._appSettings.get('deleted_jobs').jobs.length, 0);
  console.log('  ✅ Scenario 12: Legacy app_settings deleted_jobs safely migrated & verified before clearing.');

  // 13. 4-vehicle deletion count consistency, countdown labels, and multi-select permanent delete
  localStorage.removeItem(DELETED_JOBS_STORAGE_KEY);
  consumeAutoExpiredDeletedCount();
  const fourJobs = ['v1', 'v2', 'v3', 'v4'].map((suffix, idx) => ({
    ...targetJob,
    id: `job_multi_${suffix}`,
    vehicleNumber: `AP39XX100${idx + 1}`,
    createdAt: new Date(baseNow - (idx + 1) * 60_000).toISOString(),
  }));
  const activeStayJob = { ...activeKeepJob, id: 'job_active_stay' };
  localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify([activeStayJob, ...fourJobs]));
  localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify([activeStayJob, ...fourJobs]));
  const dbMulti = createSupabaseMock([activeStayJob, ...fourJobs], { hasDeletedJobsTable: true });

  for (const j of fourJobs) {
    await deleteJobRecord(j.id, { dbClient: dbMulti, checkOwner: ownerOk, nowMs: baseNow });
  }
  assert.equal(getAllJobRecords().length, 1, 'Active Vehicles count must decrease by 4');
  assert.equal(getDeletedJobRecords(baseNow).length, 4, 'Deleted Vehicles count must increase by 4');
  assert.equal(dbMulti._jobsTable.size, 1);
  assert.equal(dbMulti._deletedJobsTable.size, 4);

  const firstDeleted = getDeletedJobRecords(baseNow)[0];
  assert.equal(getRemainingRetention(firstDeleted.expiresAt, baseNow).label, '7 Days Left');
  assert.equal(
    getRemainingRetention(firstDeleted.expiresAt, baseNow + 6 * 24 * 60 * 60 * 1000).label,
    '1 Day Left'
  );
  assert.equal(
    getRemainingRetention(firstDeleted.expiresAt, baseNow + 6 * 24 * 60 * 60 * 1000 + 12 * 60 * 60 * 1000).label,
    'Expires Today'
  );

  // Select and permanently delete 2 vehicles; preserve the other 2 and active job
  const multiDelRes = await permanentlyDeleteSelectedDeletedJobRecords(
    ['job_multi_v1', 'job_multi_v3'],
    { dbClient: dbMulti, checkOwner: ownerOk, nowMs: baseNow }
  );
  assert.equal(multiDelRes.deletedCount, 2);
  assert.equal(multiDelRes.failedCount, 0);
  assert.equal(getDeletedJobRecords(baseNow).length, 2);
  assert.equal(dbMulti._deletedJobsTable.has('job_multi_v1'), false);
  assert.equal(dbMulti._deletedJobsTable.has('job_multi_v3'), false);
  assert.equal(dbMulti._deletedJobsTable.has('job_multi_v2'), true);
  assert.equal(dbMulti._deletedJobsTable.has('job_multi_v4'), true);
  assert.equal(getAllJobRecords().length, 1);
  assert.equal(dbMulti._jobsTable.has(activeStayJob.id), true);

  // Automatic 7-day expiry sync tracks expired count without touching active vehicles
  await syncDeletedJobsFromSupabase(dbMulti, baseNow + DELETED_JOB_RETENTION_MS + 1000);
  assert.equal(consumeAutoExpiredDeletedCount(), 2);
  assert.equal(getDeletedJobRecords(baseNow + DELETED_JOB_RETENTION_MS + 1000).length, 0);
  assert.equal(dbMulti._jobsTable.size, 1);
  console.log('  ✅ Scenario 13: 4-vehicle counts, countdown labels, multi-select permanent delete, and auto-expiry count verified.');

  console.log('\n🎉 ALL 13 DELETED VEHICLES RETENTION & MANAGEMENT TESTS PASSED!');
}

if (process.argv[2]) {
  const { pathToFileURL } = await import('node:url');
  const mod = await import(pathToFileURL(process.argv[2]).href);
  await runVehicleRestoreTests(mod);
}
