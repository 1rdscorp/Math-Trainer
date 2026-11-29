-- Math Trainer: accounts that work across devices.
--
-- Run this once in your Supabase project: Dashboard → SQL Editor → New query → paste → Run.
-- It is safe to run again (it replaces what it created before).
--
-- What it sets up:
--   * public.progress   one row per student holding their progress (a JSON document)
--   * row-level security so each signed-in student can read and change only their own row
--   * delete_my_account()  lets a signed-in student delete their own account and progress

create table if not exists public.progress (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  doc        jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  -- A generous cap: a student's progress is normally a few tens of kilobytes.
  constraint progress_doc_size check (pg_column_size(doc) < 2000000)
);

alter table public.progress enable row level security;

drop policy if exists "Students read their own progress" on public.progress;
drop policy if exists "Students add their own progress" on public.progress;
drop policy if exists "Students update their own progress" on public.progress;
drop policy if exists "Students delete their own progress" on public.progress;

create policy "Students read their own progress" on public.progress
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Students add their own progress" on public.progress
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Students update their own progress" on public.progress
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "Students delete their own progress" on public.progress
  for delete to authenticated using ((select auth.uid()) = user_id);

-- Signed-in students may use the table (the rules above still limit them to their own row);
-- visitors who are not signed in get nothing.
revoke all on public.progress from anon;
grant select, insert, update, delete on public.progress to authenticated;

-- A student deleting their own account. Runs with the owner's rights because the auth.users table
-- is not open to students, but it only ever deletes the caller's own account.
create or replace function public.delete_my_account()
returns void
language sql
security definer
set search_path = ''
as $$
  delete from auth.users where id = (select auth.uid());
$$;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
