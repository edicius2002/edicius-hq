-- The picker searches airport_catalog and archived airports absent from that catalog.
-- A watchlist is one revisioned document. Validate changed rows so a legacy route
-- can still be removed or left untouched when editing a different route.
create or replace function public.validate_airfare_route_airports()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  previous_routes jsonb := '[]';
  invalid_field text;
begin
  if jsonb_typeof(new.payload->'routes') is distinct from 'array' then
    raise exception using errcode = '22023', message = 'invalid_airfare_routes';
  end if;

  if tg_op = 'UPDATE' and old.document_key = 'airfare-routes'
     and jsonb_typeof(old.payload->'routes') = 'array' then
    previous_routes := old.payload->'routes';
  end if;

  select endpoint.field into invalid_field
    from (
      select value from jsonb_array_elements(new.payload->'routes')
      except all
      select value from jsonb_array_elements(previous_routes)
    ) changed
    cross join lateral (values ('origin', changed.value->>'origin'),
                               ('destination', changed.value->>'destination')) endpoint(field, code)
   where endpoint.code is null or endpoint.code !~ '^[A-Z]{3}$'
      or (not exists (select 1 from public.airport_catalog where code = endpoint.code)
          and not exists (select 1 from public.fare_airports where code = endpoint.code))
   limit 1;

  if found then
    raise exception using errcode = '22023', message = 'unknown_airfare_' || invalid_field;
  end if;
  return null;
end;
$$;

revoke all on function public.validate_airfare_route_airports() from public;
create trigger validate_airfare_route_airports
after insert or update on public.app_documents
for each row when (new.document_key = 'airfare-routes')
execute function public.validate_airfare_route_airports();
