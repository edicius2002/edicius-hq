-- Optional first-party metrics. Only the server assigns timestamps and the owner.
begin;
create table public.hq_page_views (
  owner_id uuid not null,
  view_id uuid not null,
  page text not null check (page in ('dashboard','finance','greenlight','investing','airfare',
    'seace/recent','seace/all-open','seace/closed','seace/published','sentiment','precios-pe')),
  seq integer not null check (seq > 0),
  visible boolean not null,
  frame_ms integer check (frame_ms >= 0),
  ttfb_ms integer check (ttfb_ms >= 0),
  fcp_ms integer check (fcp_ms >= 0),
  requests integer not null check (requests >= 0),
  transfer_bytes bigint not null check (transfer_bytes between 0 and 9007199254740991),
  errors integer not null check (errors >= 0),
  started_at timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  primary key (owner_id,view_id)
);
create index hq_page_views_recent on public.hq_page_views(owner_id,last_seen);
alter table public.hq_page_views enable row level security;
revoke all on public.hq_page_views from public, authenticated;

create function public.record_hq_view(p_view uuid, p_page text, p_seq integer,
  p_visible boolean, p_frame integer, p_ttfb integer, p_fcp integer,
  p_requests integer, p_bytes bigint, p_errors integer)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := public.neon_owner_id();
begin
  if not exists (select 1 from public.edicius_owners where owner_id=v_owner) then
    raise exception 'Owner required' using errcode='42501';
  end if;
  insert into public.hq_page_views as old
    (owner_id,view_id,page,seq,visible,frame_ms,ttfb_ms,fcp_ms,requests,transfer_bytes,errors)
  values (v_owner,p_view,p_page,p_seq,p_visible,p_frame,p_ttfb,p_fcp,p_requests,p_bytes,p_errors)
  on conflict (owner_id,view_id) do update set
    seq=p_seq, visible=p_visible, frame_ms=p_frame, ttfb_ms=p_ttfb, fcp_ms=p_fcp,
    requests=p_requests, transfer_bytes=p_bytes, errors=p_errors, last_seen=now()
  where old.seq<p_seq and old.page=p_page;
  if p_seq=1 then
    delete from public.hq_page_views where owner_id=v_owner and last_seen<now()-interval '7 days';
  end if;
end $$;
revoke all on function public.record_hq_view(uuid,text,integer,boolean,integer,integer,integer,integer,bigint,integer) from public;
grant execute on function public.record_hq_view(uuid,text,integer,boolean,integer,integer,integer,integer,bigint,integer) to authenticated;
notify pgrst, 'reload schema';
commit;
