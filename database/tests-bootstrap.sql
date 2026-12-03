-- Only for fresh local contract-test databases.
do $$
begin
  if current_database() !~ '^airfare_pagination_test_[a-f0-9]{32}$' then
    raise exception 'Expected an isolated test database';
  end if;
  if not exists (select from pg_roles where rolname = 'anon') then create role anon; end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
  if not exists (select from pg_roles where rolname = 'service_role') then create role service_role bypassrls; end if;
end;
$$;
create schema extensions;
create extension pgtap with schema extensions;
create extension pgcrypto with schema extensions;
create schema auth;
create table auth.users (
  id uuid primary key, aud text, role text, email text,
  email_confirmed_at timestamptz, created_at timestamptz, updated_at timestamptz
);
create function auth.uid() returns uuid language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
$$;
grant usage on schema auth, extensions to authenticated, anon, service_role;
