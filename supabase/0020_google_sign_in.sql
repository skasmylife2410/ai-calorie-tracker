-- 0020: "Continue with Google" (api/auth.js op "google").
-- google_sub is Google's permanent ID for the person, saved the first time they sign in with
-- Google, so the account stays linked even if they later change their recovery email.
alter table public.snapcal_users add column if not exists google_sub text;
create unique index if not exists snapcal_users_google_sub_key on public.snapcal_users (google_sub) where google_sub is not null;
