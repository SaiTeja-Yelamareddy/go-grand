import assert from 'node:assert/strict';

export async function runVehicleRestoreTests(draftStorage) {
  const {
    JOBS_STORAGE_KEY,
    DRAFTS_STORAGE_KEY,
    DELETED_JOBS_STORAGE_KEY,
    getAllJobRecords,
    getDeletedJobRecords,
    deleteJobRecord,
    restoreJobRecord,
    syncDeletedJobsFromSupabase,
    mapJobRecordToRow,
  } = draftStorage;

  const storageMap = new Map();
  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => {
      storageMap.set(k, String(v));
    },
    removeItem: (k) => {
      storageMap.delete(k);
    },
    clear: () => {
      storageMap.clear();
    },
  };

  function createSupabaseMock(initialJobs) {
    const jobsTable = new Map();
    for (const j of initialJobs) {
      jobsTable.set(j.id, mapJobRecordToRow(j));
    }
    const appSettings = new Map();

    return {
      _jobsTable: jobsTable,
      _appSettings: appSettings,
      from(table) {
        let eqKey = null;
        let eqVal = null;
        let op = 'select';
        let upsertPayload = null;

        const builder = {
          select() {
            return builder;
          },
          delete() {
            op = 'delete';
            return builder;
          },
          upsert(payload) {
            op = 'upsert';
            upsertPayload = payload;
            if (table === 'app_settings' && payload?.key) {
              appSettings.set(payload.key, payload.value);
              return Promise.resolve({ data: [payload], error: null });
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
          maybeSingle() {
            if (table === 'app_settings' && eqKey === 'key') {
              const val = appSettings.get(eqVal);
              return Promise.resolve({ data: val !== undefined ? { value: val } : null, error: null });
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
            if (op === 'delete' && table === 'jobs' && eqKey === 'id') {
              const existed = jobsTable.has(eqVal);
              if (existed) {
                jobsTable.delete(eqVal);
                return resolve({ data: [{ id: eqVal }], error: null });
              }
              return resolve({ data: [], error: null });
            }
            return resolve({ data: [], error: null });
          },
        };
        return builder;
      },
    };
  }

  console.log('===============================================================');
  console.log('🧪 VEHICLE DELETE & RESTORE PERSISTENCE TEST SUITE');
  console.log('===============================================================');

  const sampleJob = {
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

  localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify([sampleJob]));
  localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify([sampleJob]));
  const db = createSupabaseMock([sampleJob]);
  const ownerOk = () => true;
  const nonOwner = () => false;

  // 1. Unauthorized delete & restore must fail
  await assert.rejects(
    () => deleteJobRecord(sampleJob.id, { dbClient: db, checkOwner: nonOwner }),
    /Forbidden/
  );
  await assert.rejects(
    () => restoreJobRecord(sampleJob.id, { dbClient: db, checkOwner: nonOwner }),
    /Forbidden/
  );
  assert.equal(db._jobsTable.size, 1);
  console.log('  ✅ 1. Unauthorized delete & restore blocked.');

  // 2. Delete moves vehicle into Deleted Vehicles (not permanently deleted)
  const deleted = await deleteJobRecord(sampleJob.id, { dbClient: db, checkOwner: ownerOk });
  assert.equal(deleted.id, sampleJob.id);
  assert.equal(getAllJobRecords().length, 0);
  assert.equal(db._jobsTable.size, 0);
  assert.equal(getDeletedJobRecords().length, 1);
  assert.equal(db._appSettings.get('deleted_jobs').jobs.length, 1);
  console.log('  ✅ 2. Delete moves vehicle to persistent deleted_jobs without permanent loss.');

  // 3. Invalid ID restore fails cleanly
  await assert.rejects(
    () => restoreJobRecord('', { dbClient: db, checkOwner: ownerOk }),
    /Invalid vehicle record ID/
  );
  await assert.rejects(
    () => restoreJobRecord('non_existent_id', { dbClient: db, checkOwner: ownerOk }),
    /not found/
  );
  console.log('  ✅ 3. Invalid / missing vehicle ID rejected cleanly.');

  // 4. Simulated page refresh before restore: deleted list still loads from Supabase
  localStorage.removeItem(DELETED_JOBS_STORAGE_KEY);
  const syncedDeletedAfterRefresh = await syncDeletedJobsFromSupabase(db);
  assert.equal(syncedDeletedAfterRefresh.length, 1);
  assert.equal(syncedDeletedAfterRefresh[0].price, '1499');
  assert.equal(syncedDeletedAfterRefresh[0].discount, '100');
  console.log('  ✅ 4. Deleted vehicle survives page refresh via Supabase sync.');

  // 5. Restore moves record back to active list, removes from deleted list, and preserves all details & pricing
  const restored = await restoreJobRecord(sampleJob.id, { dbClient: db, checkOwner: ownerOk });
  assert.equal(restored.id, sampleJob.id);
  assert.equal(restored.vehicleNumber, 'AP39AB1234');
  assert.equal(restored.price, '1499');
  assert.equal(restored.discount, '100');
  assert.deepEqual(restored.services, ['Full wash', 'Interior cleaning']);
  assert.equal(getAllJobRecords().length, 1);
  assert.equal(db._jobsTable.size, 1);
  assert.equal(getDeletedJobRecords().length, 0);
  assert.equal(db._appSettings.get('deleted_jobs').jobs.length, 0);
  console.log('  ✅ 5. Restore returns vehicle to active list, removes from deleted list, preserves pricing/details.');

  // 6. Repeated Restore clicks do not duplicate records or throw
  await restoreJobRecord(sampleJob.id, { dbClient: db, checkOwner: ownerOk });
  await restoreJobRecord(sampleJob, { dbClient: db, checkOwner: ownerOk });
  assert.equal(getAllJobRecords().length, 1);
  assert.equal(db._jobsTable.size, 1);
  assert.equal(getDeletedJobRecords().length, 0);
  console.log('  ✅ 6. Repeated Restore clicks are idempotent with zero duplicates.');

  console.log('\n🎉 ALL VEHICLE DELETE & RESTORE TESTS PASSED!');
}

// Auto-run when invoked directly with a compiled draftStorage module path in argv[2]
if (process.argv[2]) {
  const { pathToFileURL } = await import('node:url');
  const mod = await import(pathToFileURL(process.argv[2]).href);
  await runVehicleRestoreTests(mod);
}
