-- One row for each measured band. Bind owner, pilot start, window start,
-- window end and the original 48-hour baseline start in that order.
WITH settings AS (
    SELECT %s::uuid AS owner_id, %s::timestamptz AS pilot_start,
           %s::timestamptz AS lo, %s::timestamptz AS hi, %s::timestamptz AS baseline_lo
), watch AS (
    SELECT payload, updated_at FROM public.app_documents, settings
    WHERE document_key = 'airfare-routes' AND app_documents.owner_id = settings.owner_id
), months AS (
    SELECT DISTINCT upper(r->>'origin') AS origin, upper(r->>'destination') AS destination, m.month
    FROM watch CROSS JOIN LATERAL jsonb_array_elements(payload->'routes') r
    CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(r->'months')='array' THEN r->'months'
             ELSE jsonb_build_array(coalesce(nullif(r->>'month',''),left(r->>'flightDate',7))) END
    ) m(month)
), bands(first_day,last_day,cadence) AS (VALUES (0,14,10),(15,45,30)),
eligible AS (
    SELECT origin,destination,day::date AS flight_date,cadence,
           greatest(lo,(day - last_day * interval '1 day') AT TIME ZONE 'UTC') AS start_at,
           least(hi,(day + (1-first_day) * interval '1 day') AT TIME ZONE 'UTC') AS end_at
    FROM months CROSS JOIN settings CROSS JOIN bands
    CROSS JOIN LATERAL generate_series(
        -- Departures older than yesterday can already have been compacted.
        greatest((lo AT TIME ZONE 'UTC')::date + first_day,(hi AT TIME ZONE 'UTC')::date - 1)::timestamp,
        ((hi AT TIME ZONE 'UTC')::date + last_day)::timestamp,interval '1 day'
    ) day
    WHERE to_char(day,'YYYY-MM')=month
), windows AS (SELECT * FROM eligible WHERE end_at > start_at),
points AS (
    SELECT cadence,origin,destination,flight_date,start_at AS at,false AS valid FROM windows
    UNION ALL SELECT cadence,origin,destination,flight_date,end_at,false FROM windows
    UNION ALL SELECT w.cadence,w.origin,w.destination,w.flight_date,c.checked_at,true
    FROM windows w JOIN public.fare_checks c USING(origin,destination,flight_date)
    WHERE c.kind='board' AND c.checked_at >= w.start_at AND c.checked_at < w.end_at
      AND c.outcome IN ('changed','unchanged','rebaselined','no-offers')
), intervals AS (
    SELECT *,extract(epoch FROM at-lag(at) OVER (
        PARTITION BY cadence,origin,destination,flight_date ORDER BY at))/60 AS minutes FROM points
), measured AS (
    SELECT cadence,origin,destination,flight_date,count(minutes) AS gaps,
           count(*) FILTER (WHERE minutes <= cadence+2) AS timely,
           count(DISTINCT floor(extract(epoch FROM at)/(cadence*60))) FILTER (WHERE valid) AS slots,
           floor(extract(epoch FROM max(at))/(cadence*60)) -
           floor(extract(epoch FROM min(at))/(cadence*60)) +
           (mod(extract(epoch FROM max(at)),cadence*60) <> 0)::int AS expected
    FROM intervals GROUP BY cadence,origin,destination,flight_date
), manual AS (
    SELECT created_at >= lo AS trial,
           CASE WHEN created_at >= lo THEN hi ELSE pilot_start END AS cutoff,claimed_at,created_at
    FROM public.collector_requests r CROSS JOIN settings s WHERE r.owner_id=s.owner_id
      AND operation='airfare-route' AND ((created_at >= baseline_lo AND created_at < pilot_start)
                                      OR (created_at >= lo AND created_at < hi))
)
SELECT b.cadence, count(m.flight_date) AS route_dates,coalesce(bool_and(m.slots>0),false) AS coverage,
       sum(m.timely) AS timely,sum(m.gaps) AS gaps,sum(m.slots) AS slots,sum(m.expected) AS expected,
       (SELECT updated_at <= lo FROM watch CROSS JOIN settings) AS stable_watch,
       (SELECT now() >= hi FROM settings) AS window_complete,
       (SELECT count(*) FROM manual WHERE trial) AS requests,
       (SELECT count(*) FROM manual WHERE trial AND (claimed_at IS NULL OR claimed_at >= cutoff)) AS unclaimed,
       (SELECT max(extract(epoch FROM claimed_at-created_at)) FROM manual
           WHERE trial AND claimed_at < cutoff) AS max_wait,
       (SELECT max(extract(epoch FROM claimed_at-created_at)) FROM manual
           WHERE NOT trial AND claimed_at < cutoff) AS baseline_wait
FROM bands b LEFT JOIN measured m USING(cadence) GROUP BY b.cadence ORDER BY b.cadence;
