-- 0024_snapcal_watch.sql — the watch link (api/_watch.js): one private key per person, which an
-- app on their phone uses to deliver the workouts their watch recorded. The workouts themselves
-- go into snapcal_exercise; this holds the key, when something last arrived, and the last two
-- days of active-calorie readings (to price a workout whose calories come in a later delivery).
create table if not exists public.snapcal_watch (
  owner text primary key,
  key text not null unique,
  created_at timestamptz not null default now(),
  last_seen timestamptz,
  summary jsonb,
  recent jsonb not null default '[]'::jsonb
);
alter table public.snapcal_watch enable row level security;
