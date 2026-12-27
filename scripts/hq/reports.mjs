// Each report uses the configured owner ($1) and a JSON object of filters ($2).
// The caller checks edicius_owners before reading even the shared fare projections.
export const reports = {
  // Seek the first observation of each successive source in owner/source/time order.
  dashboard: `
    with recursive rates as (
      (select source, buy, sell, sell-buy as spread, effective_at, observed_at
       from public.fx_observations where owner_id=$1
       order by source, effective_at desc, observed_at desc limit 1)
      union all
      select next_rate.* from rates previous cross join lateral (
        select source, buy, sell, sell-buy, effective_at, observed_at
        from public.fx_observations where owner_id=$1 and source>previous.source
        order by source, effective_at desc, observed_at desc limit 1
      ) next_rate
    ), posts as (
      select count(*)::int as posts_48h, max(posted_at) as latest_post
      from public.tweet_posts where owner_id=$1 and posted_at >= now()-interval '48 hours'
    )
    select rates.*, posts.* from posts left join rates on true order by source`,

  finance: `
    with active as (
      select updated_at, revision, diagram
      from public.finance_documents d,
        jsonb_array_elements(d.payload->'diagrams') with ordinality a(diagram,idx)
      where owner_id=$1 and document_key='finance'
      order by (diagram->>'id'=payload->>'activeDiagramId') desc nulls last, idx limit 1
    ), nodes as (
      select value as node from active, jsonb_each(diagram->'nodes')
    ), balances as (
      select node->>'asset' as asset, count(*)::int as holdings,
        count(*) filter(where node->>'amount' is null)::int as unset,
        sum((node->>'amount')::numeric) as balance
      from nodes where node->>'kind'='holding' and node->'active' is distinct from 'false'::jsonb
      group by 1
    )
    select asset, balance, holdings, unset,
      (select count(*)::int from nodes where node->>'kind'='account') as accounts,
      (select count(*)::int from nodes where node->>'kind'='job') as jobs,
      jsonb_array_length(diagram->'flowOrder') as flows, revision, updated_at
    from active left join balances on true order by asset`,

  greenlight: `
    with days as (
      select key as day, coalesce(nullif(value->>'currency',''),'USD') as currency,
        (value#>>'{Deliverable,amount}')::numeric as amount, updated_at
      from public.app_documents, jsonb_each(payload->'stats')
      where owner_id=$1 and document_key='greenlight'
        and jsonb_typeof(value#>'{Deliverable,amount}')='number'
    )
    select currency, count(*)::int as days, sum(amount) as gross, max(day) as latest_day,
      sum(amount) filter (where day::date >= date_trunc('week',now() at time zone 'America/Lima')
        and day::date <= (now() at time zone 'America/Lima')::date) as week_to_date,
      max(updated_at) as updated_at
    from days group by currency order by currency`,

  investing: `
    with symbols as (
      select entry->>'symbol' as symbol, null::numeric as quantity, null::numeric as cost
        from public.app_documents, jsonb_array_elements(payload->'entries') entry
        where owner_id=$1 and document_key='watchlist'
      union all
      select p->>'symbol', (p->>'quantity')::numeric, (p->>'averageCost')::numeric
        from public.app_documents, jsonb_array_elements(payload->'positions') p
        where owner_id=$1 and document_key='portfolio'
      union all select $2::jsonb->>'symbol', null, null
    ), wanted as (
      select symbol, max(quantity) as quantity, max(cost) as cost from symbols
      where symbol is not null and ($2::jsonb->>'symbol' is null or symbol=$2::jsonb->>'symbol') group by symbol
    )
    select w.symbol, q.payload->>'currency' as currency, q.payload->'price' as price,
      q.payload->'changePercent' as change_pct, w.quantity,
      round(w.quantity*(q.payload->>'price')::numeric,2) as market_value,
      round(w.quantity*((q.payload->>'price')::numeric-w.cost),2) as unrealized,
      q.fetched_at
    from wanted w left join public.market_quotes q on q.owner_id=$1 and q.symbol=w.symbol
    order by w.symbol`,

  airfare: `
    with watches as (
      select distinct r->>'origin' as origin,r->>'destination' as destination, month,
        coalesce(r->>'currency','USD') as currency
      from public.app_documents, jsonb_array_elements(payload->'routes') r,
        jsonb_array_elements_text(coalesce(r->'months','[]') ||
          jsonb_build_array(r->>'month',left(r->>'flightDate',7))) month
      where owner_id=$1 and document_key='airfare-routes'
        and month >= to_char(now() at time zone 'America/Lima','YYYY-MM')
        and ($2::jsonb->>'pair' is null or (r->>'origin')||'-'||(r->>'destination')=$2::jsonb->>'pair')
    )
    select w.origin,w.destination,w.month,w.currency,flights.*,checks.*,m.built_at
    from watches w left join public.fare_month_projections m using(origin,destination,month)
      cross join lateral (
        select count(f.price)::int as priced_flights, min(f.price) as lowest,
          max(f.last_seen_at) as last_seen_at
        from public.fare_flight_projections f where f.origin=w.origin and f.destination=w.destination
        and f.month=w.month and f.present and not f.current_unconfirmed
        and f.offer->>'currency'=w.currency
        and left(f.offer->>'departureAt',10)>=(select to_char(now() at time zone 'America/Lima','YYYY-MM-DD'))
      ) flights
      cross join lateral (
        select floor(extract(epoch from now()-min(confirmed))/3600)::int as oldest_check_hours,
          count(*) filter(where confirmed < now()-interval '24 hours')::int as stale_days,
          count(*) filter(where confirmed is null)::int as unconfirmed_days,
          count(error_code)::int as failed_days
        from (
          select (d->>'checkedAt')::timestamptz as confirmed,d->>'lastErrorCode' as error_code
          from jsonb_array_elements(m.payload->'departureChecks') d
          where d->>'flightDate'>=to_char(now() at time zone 'America/Lima','YYYY-MM-DD')
        ) departures
      ) checks order by w.month,w.origin,w.destination`,

  // Same buckets and exclusion keys as read_owner_seace_page, in one pass without loading documents.
  seace: `
    with scope as (
      select coalesce($2::jsonb->>'region','Arequipa') as region,
        coalesce(($2::jsonb->>'year')::int,extract(year from now() at time zone 'America/Lima')::int) as year
    ), counts as (
      select case when r.kind='contracts' then 'published'
        when r.open_until is null or r.open_until<=now() then 'closed'
        when r.published_at between now()-interval '24 hours' and now() then 'recent'
        else 'all-open' end as view, count(*)::int as records
      from public.seace_records r join scope using(region,year)
      where r.owner_id=$1 and r.is_minor and not exists (
        select 1 from public.seace_exclusions e where e.owner_id=r.owner_id and e.record_key=
        case when r.kind='processes' then 'process:'||array_to_json(array[
          coalesce(r.payload->>'region',''),coalesce(r.payload->>'code',''),
          coalesce(r.payload->>'published',''),coalesce(r.payload->>'entity','')])::text
        else 'minor:'||array_to_json(array[coalesce(r.payload->>'region',''),
          -- Inline seace_js_trim so PostgreSQL can fold the character set once.
          upper(btrim(coalesce(r.payload->>'code',''), E' \\t\\n\\r\\f\\v' || chr(160) || chr(5760)
            || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197)
            || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232)
            || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279)))])::text end)
      group by 1
    )
    select 'seace/'||v.view as page,scope.*,coalesce(records,0) as records,
      (select jsonb_object_agg(s.kind,s.fetched_at) from public.seace_sync_state s where s.owner_id=$1
       and s.region=scope.region and s.year=scope.year) as source_sync,
      (select min(fetched_at) from public.seace_sync_state s where s.owner_id=$1
       and s.region=scope.region and s.year=scope.year
       and (s.kind='contracts')=(v.view='published')) as oldest_sync
    from scope cross join unnest(array['recent','all-open','closed','published']) v(view)
    left join counts using(view) where $2::jsonb->>'page' is null or $2::jsonb->>'page'='seace/'||v.view`,

  sentiment: `
    select source,score,classification,payload->'stale' as stale,as_of,fetched_at,
      (select jsonb_object_agg(i->>'key',i->'score') from jsonb_array_elements(payload->'indicators') i)
        as indicators
    from (select source,score,classification,payload,as_of,fetched_at
      from public.sentiment_snapshots where owner_id=$1 order by as_of desc limit 1) latest`,

  collectors: `
    select distinct on (collector) collector,status,records_seen,records_written,records_failed,
      error_code,heartbeat_at,completed_at
    from public.collector_runs where owner_id=$1 order by collector,started_at desc`,

  usage: `
    with pages as (select jsonb_array_elements_text($2::jsonb->'pages') as page)
    select p.page,count(t.view_id)::int as views,
      count(*) filter(where t.visible and t.last_seen>now()-interval '75 seconds')::int as active_views,
      round(avg(t.frame_ms)) as avg_frame_ms,
      percentile_disc(0.95) within group(order by t.frame_ms) as p95_frame_ms,
      round(avg(t.ttfb_ms)) as avg_ttfb_ms,round(avg(t.fcp_ms)) as avg_fcp_ms,
      sum(t.requests) as requests,sum(t.transfer_bytes) as transfer_bytes,
      sum(t.errors) as errors,max(t.last_seen) as last_seen
    from pages p left join public.hq_page_views t on t.page=p.page and t.owner_id=$1
      and t.last_seen>=now()-make_interval(mins=>($2::jsonb->>'minutes')::int)
    group by p.page order by p.page`,
};
