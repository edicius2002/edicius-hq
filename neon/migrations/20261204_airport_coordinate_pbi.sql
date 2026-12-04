-- The route picker and saved watches use PBI for the airport listed as DJT
-- in the coordinate reference. Both codes identify the same endpoints on the map.
insert into public.airport_coordinate_reference (code, latitude, longitude)
select 'PBI', latitude, longitude
from public.airport_coordinate_reference
where code = 'DJT'
on conflict (code) do nothing;
