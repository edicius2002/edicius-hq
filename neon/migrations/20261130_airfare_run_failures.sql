ALTER TABLE public.collector_runs
    ADD COLUMN IF NOT EXISTS failure_details jsonb;
