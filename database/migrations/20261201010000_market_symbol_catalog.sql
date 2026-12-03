create table public.market_symbol_catalog (
  owner_id uuid primary key references public.edicius_owners(owner_id) on delete cascade,
  version text not null check (version ~ '^[0-9a-f]{64}$'),
  gzip_base64 text not null check (length(gzip_base64) > 0)
);
alter table public.market_symbol_catalog enable row level security;
revoke all on public.market_symbol_catalog from public, anon, authenticated;
grant select on public.market_symbol_catalog to authenticated;
grant select, insert, update on public.market_symbol_catalog to service_role;
create policy market_symbol_catalog_read on public.market_symbol_catalog for select to authenticated
  using (owner_id = (select auth.uid()));
