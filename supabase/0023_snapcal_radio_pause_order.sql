-- 0023_snapcal_radio_pause_order.sql — the radio can be paused for everyone, and a waiting song
-- can be moved up to play next (api/_radio.js: radioPause, radioResume, radioNext, radioPlayNow).
--
-- paused_at / paused_by: set on the song on air while the group has it paused. The song's clock
--   stands still meanwhile; resuming moves started_at forward by the length of the pause, so
--   every phone picks up at the same second again.
-- sort_at: where a waiting song stands in the queue when someone has moved it; null means its
--   place is when it was added (added_at), as before.
alter table public.snapcal_radio_tracks
  add column if not exists paused_at timestamptz,
  add column if not exists paused_by text,
  add column if not exists sort_at timestamptz;
