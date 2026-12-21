-- 0022_snapcal_radio_searches.sql — song searches the radio already made (api/_radio.js).
-- YouTube allows about a hundred searches a day per key; the same search by anyone in the last
-- two weeks is answered from here instead. k = sha256 of the lower-cased search text.
create table if not exists public.snapcal_radio_searches (
  k text primary key,
  q text not null,
  results jsonb not null,
  at timestamptz not null default now()
);
alter table public.snapcal_radio_searches enable row level security;
