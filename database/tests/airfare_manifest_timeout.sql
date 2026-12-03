-- Read-only catalog regression; safe to run before and after the migration.
begin;
select plan(4);
select ok(
  (select proconfig @> array['statement_timeout=30s'] from pg_proc
   where oid = 'public.airfare_dataset_manifest()'::regprocedure),
  'manifest has its own 30s statement deadline'
);
select ok(has_function_privilege('service_role', 'public.airfare_dataset_manifest()', 'EXECUTE'),
  'collector can execute the manifest');
select ok(not has_function_privilege('anon', 'public.airfare_dataset_manifest()', 'EXECUTE'),
  'anonymous users cannot execute the manifest');
select ok(not has_function_privilege('authenticated', 'public.airfare_dataset_manifest()', 'EXECUTE'),
  'authenticated browser users cannot execute the manifest');
select * from finish();
rollback;
