-- psql -v start_at=<ISO-8601 timestamp> -v owner_id=<watch owner> -f this-file
-- Evaluate against the owner's current watch. Keep the watch fixed for a
-- like-for-like comparison with the preceding 48 hours.
WITH bounds AS (
    SELECT :'start_at'::timestamptz AS from_at,
           least(now(), :'start_at'::timestamptz + interval '48 hours') AS until_at
), watches AS (
    SELECT DISTINCT upper(route->>'origin') AS origin, upper(route->>'destination') AS destination,
           selected.month
    FROM public.app_documents a CROSS JOIN LATERAL jsonb_array_elements(a.payload->'routes') route
    CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(route->'months') = 'array' THEN route->'months'
             ELSE jsonb_build_array(coalesce(nullif(route->>'month',''), left(route->>'flightDate',7))) END
    ) selected(month)
    WHERE a.document_key = 'airfare-routes' AND a.owner_id = :'owner_id'::uuid
), eligible AS (
    SELECT w.origin, w.destination, day::date AS flight_date,
           greatest(from_at, (day - interval '14 days') AT TIME ZONE 'UTC') AS lo,
           least(until_at, (day + interval '1 day') AT TIME ZONE 'UTC') AS hi
    FROM watches w CROSS JOIN bounds
    CROSS JOIN LATERAL generate_series(
        date_trunc('day', from_at AT TIME ZONE 'UTC'),
        date_trunc('day', until_at AT TIME ZONE 'UTC') + interval '14 days', interval '1 day'
    ) day
    WHERE to_char(day,'YYYY-MM') = w.month
), checks AS (
    SELECT e.origin,e.destination,e.flight_date,c.checked_at,c.outcome
    FROM eligible e JOIN public.fare_checks c USING (origin,destination,flight_date)
    WHERE c.kind='board' AND c.checked_at >= e.lo AND c.checked_at < e.hi
), points AS (
    SELECT origin,destination,flight_date,lo AS at FROM eligible WHERE hi > lo
    UNION ALL SELECT origin,destination,flight_date,hi FROM eligible WHERE hi > lo
    UNION ALL SELECT origin,destination,flight_date,checked_at FROM checks
        WHERE outcome IN ('changed','unchanged','rebaselined','no-offers')
), gaps AS (
    SELECT extract(epoch FROM (at - lag(at) OVER (
        PARTITION BY origin,destination,flight_date ORDER BY at))) / 60 AS minutes FROM points
), manual AS (
    SELECT r.claimed_at,r.created_at FROM public.collector_requests r CROSS JOIN bounds
    WHERE r.operation='airfare-route' AND r.owner_id=:'owner_id'::uuid
      AND r.created_at >= from_at AND r.created_at < until_at
)
SELECT (SELECT count(*) FROM eligible WHERE hi > lo) AS selected_route_dates,
       (SELECT count(DISTINCT (origin,destination,flight_date)) FROM checks
        WHERE outcome IN ('changed','unchanged','rebaselined','no-offers')) AS dates_with_valid_read,
       count(minutes) AS gaps_including_window_edges,
       round((percentile_cont(.95) WITHIN GROUP (ORDER BY minutes))::numeric,2) AS p95_minutes,
       round(100.0 * count(*) FILTER (WHERE minutes <= 12) / nullif(count(minutes),0),2) AS pct_within_12m,
       (SELECT count(*) FROM checks WHERE outcome='error') AS near_errors,
       (SELECT count(*) FROM manual) AS manual_requests,
       (SELECT count(*) FROM manual WHERE claimed_at IS NULL) AS manual_unclaimed,
       (SELECT round(extract(epoch FROM max(claimed_at-created_at))) FROM manual) AS max_manual_claim_seconds
FROM gaps;
