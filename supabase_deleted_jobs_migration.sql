-- ==============================================================================
-- GO GRAND: 7-DAY DELETED VEHICLES RETENTION MIGRATION
-- Dedicated public.deleted_jobs table + RLS + Indexes + Migration + Daily Cleanup
-- Safe to run multiple times (idempotent). Never modifies active public.jobs.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.deleted_jobs (
    id TEXT PRIMARY KEY,
    job_data JSONB NOT NULL,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    deleted_by TEXT NOT NULL DEFAULT 'Owner',
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (timezone('utc'::text, now()) + interval '7 days')
);

CREATE INDEX IF NOT EXISTS idx_deleted_jobs_expires_at
    ON public.deleted_jobs (expires_at);

CREATE INDEX IF NOT EXISTS idx_deleted_jobs_deleted_at
    ON public.deleted_jobs (deleted_at DESC);

ALTER TABLE public.deleted_jobs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.deleted_jobs FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.deleted_jobs TO authenticated, service_role;

DROP POLICY IF EXISTS "Allow read operations on deleted_jobs" ON public.deleted_jobs;
DROP POLICY IF EXISTS "Allow owner read operations on deleted_jobs" ON public.deleted_jobs;
CREATE POLICY "Allow owner read operations on deleted_jobs"
    ON public.deleted_jobs
    FOR SELECT
    USING (
        auth.role() = 'service_role'
        OR (
            auth.role() = 'authenticated'
            AND (auth.jwt() -> 'app_metadata' ->> 'role') = 'OWNER'
        )
    );

DROP POLICY IF EXISTS "Allow validated inserts on deleted_jobs" ON public.deleted_jobs;
DROP POLICY IF EXISTS "Allow owner validated inserts on deleted_jobs" ON public.deleted_jobs;
CREATE POLICY "Allow owner validated inserts on deleted_jobs"
    ON public.deleted_jobs
    FOR INSERT
    WITH CHECK (
        (
            auth.role() = 'service_role'
            OR (
                auth.role() = 'authenticated'
                AND (auth.jwt() -> 'app_metadata' ->> 'role') = 'OWNER'
            )
        )
        AND length(trim(id)) > 0
        AND jsonb_typeof(job_data) = 'object'
        AND deleted_by = 'Owner'
    );

DROP POLICY IF EXISTS "Allow updates on deleted_jobs" ON public.deleted_jobs;
DROP POLICY IF EXISTS "Allow owner updates on deleted_jobs" ON public.deleted_jobs;
CREATE POLICY "Allow owner updates on deleted_jobs"
    ON public.deleted_jobs
    FOR UPDATE
    USING (
        auth.role() = 'service_role'
        OR (
            auth.role() = 'authenticated'
            AND (auth.jwt() -> 'app_metadata' ->> 'role') = 'OWNER'
        )
    )
    WITH CHECK (
        (
            auth.role() = 'service_role'
            OR (
                auth.role() = 'authenticated'
                AND (auth.jwt() -> 'app_metadata' ->> 'role') = 'OWNER'
            )
        )
        AND length(trim(id)) > 0
        AND jsonb_typeof(job_data) = 'object'
        AND deleted_by = 'Owner'
    );

DROP POLICY IF EXISTS "Allow deletions on deleted_jobs" ON public.deleted_jobs;
DROP POLICY IF EXISTS "Allow owner deletions on deleted_jobs" ON public.deleted_jobs;
CREATE POLICY "Allow owner deletions on deleted_jobs"
    ON public.deleted_jobs
    FOR DELETE
    USING (
        auth.role() = 'service_role'
        OR (
            auth.role() = 'authenticated'
            AND (auth.jwt() -> 'app_metadata' ->> 'role') = 'OWNER'
        )
    );

-- ==============================================================================
-- Safe, idempotent migration from legacy app_settings (key = 'deleted_jobs')
-- Verifies all legacy records exist in public.deleted_jobs before clearing old key.
-- ==============================================================================
DO $$
DECLARE
    legacy_jobs JSONB;
    legacy_count INT := 0;
    migrated_count INT := 0;
BEGIN
    SELECT value -> 'jobs'
      INTO legacy_jobs
      FROM public.app_settings
     WHERE key = 'deleted_jobs';

    IF legacy_jobs IS NOT NULL AND jsonb_typeof(legacy_jobs) = 'array' THEN
        legacy_count := jsonb_array_length(legacy_jobs);

        IF legacy_count > 0 THEN
            INSERT INTO public.deleted_jobs (id, job_data, deleted_at, deleted_by, expires_at)
            SELECT
                item ->> 'id' AS id,
                item AS job_data,
                COALESCE(NULLIF(item ->> 'deletedAt', '')::timestamptz, timezone('utc'::text, now())) AS deleted_at,
                COALESCE(NULLIF(item ->> 'deletedBy', ''), 'Owner') AS deleted_by,
                COALESCE(
                    NULLIF(item ->> 'expiresAt', '')::timestamptz,
                    COALESCE(NULLIF(item ->> 'deletedAt', '')::timestamptz, timezone('utc'::text, now())) + interval '7 days'
                ) AS expires_at
            FROM jsonb_array_elements(legacy_jobs) AS item
            WHERE COALESCE(item ->> 'id', '') <> ''
            ON CONFLICT (id) DO NOTHING;

            SELECT COUNT(*)
              INTO migrated_count
              FROM public.deleted_jobs d
             WHERE d.id IN (
                 SELECT elem ->> 'id'
                 FROM jsonb_array_elements(legacy_jobs) AS elem
                 WHERE COALESCE(elem ->> 'id', '') <> ''
             );

            IF migrated_count >= legacy_count THEN
                UPDATE public.app_settings
                   SET value = jsonb_build_object('jobs', '[]'::jsonb, 'migrated_to_table_at', timezone('utc'::text, now())),
                       updated_at = timezone('utc'::text, now())
                 WHERE key = 'deleted_jobs';
            END IF;
        END IF;
    END IF;
END $$;

-- ==============================================================================
-- Automatic idempotent cleanup function (never touches public.jobs)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.cleanup_expired_deleted_jobs()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    removed_count INTEGER := 0;
BEGIN
    DELETE FROM public.deleted_jobs
     WHERE expires_at <= timezone('utc'::text, now());
    GET DIAGNOSTICS removed_count = ROW_COUNT;
    RETURN removed_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_expired_deleted_jobs() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_deleted_jobs() TO service_role;

-- Schedule daily cleanup at 02:00 UTC if pg_cron extension is available
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
        PERFORM cron.unschedule('go-grand-cleanup-expired-deleted-jobs')
        WHERE EXISTS (
            SELECT 1 FROM cron.job WHERE jobname = 'go-grand-cleanup-expired-deleted-jobs'
        );
        PERFORM cron.schedule(
            'go-grand-cleanup-expired-deleted-jobs',
            '0 2 * * *',
            'SELECT public.cleanup_expired_deleted_jobs();'
        );
    END IF;
END $$;
