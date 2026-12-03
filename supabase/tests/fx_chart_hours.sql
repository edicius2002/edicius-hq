begin;
select plan(5);
insert into auth.users(id) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
insert into public.edicius_owners(owner_id) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
insert into public.fx_observations(owner_id,source,effective_at,observed_at,buy,sell)
select 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, source,
       local_time at time zone 'America/Lima', local_time at time zone 'America/Lima', buy, 4.0
from (values
  ('kambista', timestamp '2026-10-02 08:59:59', 3.1),
  ('kambista', timestamp '2026-10-02 09:00:00', 3.2),
  ('kambista', timestamp '2026-10-02 18:59:59', 3.3),
  ('kambista', timestamp '2026-10-02 19:00:00', 3.4),
  ('kambista', timestamp '2026-10-03 09:00:00', 3.5),
  ('kambista', timestamp '2026-10-03 14:00:00', 3.6),
  ('kambista', timestamp '2026-10-04 12:00:00', 3.7),
  ('dollarhouse', timestamp '2026-10-03 12:00:00', 3.8),
  ('sbs', timestamp '2026-10-02 00:00:00', 3.9)
) fixture(source,local_time,buy);

set local role authenticated;
select set_config('request.jwt.claims','{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}',true);
select is((select jsonb_agg(point->'buy' order by point->>'effective_at')
  from jsonb_array_elements(public.read_fx_chart_history('kambista','ALL')->'points') point),
  '[3.3,3.5]'::jsonb, 'use the last in-session capture on Friday and Saturday, omit Sunday');
select is(public.read_fx_chart_history('dollarhouse','ALL')->'points','[]'::jsonb,'DollarHouse has no Saturday session');
select is(public.read_fx_chart_history('sbs','ALL')->'points'->0->'buy','3.9'::jsonb,'keep published daily references at midnight');
select is(jsonb_array_length(public.read_fx_history('kambista','ALL')->'points'),3,'raw history retains all days');
select set_config('request.jwt.claims','{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated"}',true);
select throws_ok($$select public.read_fx_chart_history('sbs','ALL')$$,'42501','owner access required','non-owner denied');
select * from finish();
rollback;
