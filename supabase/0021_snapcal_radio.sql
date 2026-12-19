-- 0021_snapcal_radio.sql — the group radio (api/_radio.js, ops radio* through api/groups.js).
-- One shared queue of songs per group. A song is a YouTube video id; the music itself is played
-- by each phone's YouTube (or Spotify) player and never passes through here.
create table if not exists public.snapcal_radio_tracks (
  id text primary key,
  group_id text not null,
  yt text not null,
  title text not null,
  channel text,
  duration_s integer,
  added_by text not null,
  added_at timestamptz not null default now(),
  started_at timestamptz,
  ended_at timestamptz,
  skipped_by text
);
create index if not exists snapcal_radio_tracks_group on public.snapcal_radio_tracks (group_id, ended_at, added_at);
create index if not exists snapcal_radio_tracks_by on public.snapcal_radio_tracks (added_by);

-- who is tuned in right now (a row is refreshed while their radio is open)
create table if not exists public.snapcal_radio_listeners (
  group_id text not null,
  username text not null,
  source text not null default 'youtube',
  seen_at timestamptz not null default now(),
  primary key (group_id, username)
);

alter table public.snapcal_radio_tracks enable row level security;
alter table public.snapcal_radio_listeners enable row level security;
