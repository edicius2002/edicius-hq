-- Chart reads use the published weekly hours in Lima. The archive retains every capture.
create function public.read_fx_chart_history(p_source text, p_range text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_since timestamptz;
  v_daily boolean;
begin
  if v_owner is null or not exists (select 1 from public.edicius_owners where owner_id = v_owner) then
    raise exception 'owner access required' using errcode = '42501';
  end if;
  if p_range is null or p_range not in ('1D','7D','1M','1Y','ALL') or p_source is null
     or p_source not in ('kambista','tu-cambista','securex','cambio-seguro','dollarhouse','rextie','tkambio','bcrp','sbs') then
    raise exception 'invalid FX source or range' using errcode = '22023';
  end if;
  v_since := case p_range when '1D' then now() - interval '1 day' when '7D' then now() - interval '7 days'
    when '1M' then now() - interval '1 month' when '1Y' then now() - interval '1 year' else '-infinity'::timestamptz end;
  v_daily := p_range in ('1M','1Y','ALL') or p_source in ('bcrp','sbs');

  return (
    with hours(source, weekday_open, weekday_close, sat_open, sat_close) as (
      values
        ('kambista',     time '09:00', time '19:00', time '09:00', time '14:00'),
        ('tu-cambista',  time '08:00', time '21:30', time '09:00', time '14:30'),
        ('securex',      time '09:00', time '19:00', time '09:00', time '14:00'),
        ('cambio-seguro',time '08:00', time '20:00', time '09:00', time '15:00'),
        ('dollarhouse',  time '09:00', time '18:00', null,         null),
        ('rextie',       time '08:30', time '19:00', time '09:00', time '15:00'),
        ('tkambio',      time '09:00', time '19:00', time '09:00', time '14:00')
    ), eligible as (
      select o.*, local_time::date as session_day
      from public.fx_observations o
      left join hours h on h.source = o.source
      cross join lateral (select o.effective_at at time zone 'America/Lima' as local_time) lima
      where o.owner_id = v_owner and o.source = p_source and o.effective_at between v_since and now()
        and (o.source in ('bcrp','sbs') or case extract(isodow from local_time)
          when 7 then false
          when 6 then local_time::time >= h.sat_open and local_time::time < h.sat_close
          else local_time::time >= h.weekday_open and local_time::time < h.weekday_close
        end)
    ), points as (
      -- Keep the latest revision of each instant, or the last eligible instant of each Lima day.
      select distinct on (case when v_daily then session_day::timestamp at time zone 'America/Lima' else effective_at end)
        owner_id, source, effective_at, observed_at, buy, sell, context
      from eligible
      order by (case when v_daily then session_day::timestamp at time zone 'America/Lima' else effective_at end),
               effective_at desc, observed_at desc
    )
    select jsonb_build_object(
      'aggregation', case when v_daily then 'daily' else 'observations' end,
      'points', coalesce(jsonb_agg(to_jsonb(points) order by effective_at), '[]'::jsonb)
    ) from points
  );
end $$;

revoke all on function public.read_fx_chart_history(text,text) from public, anon, authenticated, service_role;
grant execute on function public.read_fx_chart_history(text,text) to authenticated;
