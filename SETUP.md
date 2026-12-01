# One-time database update (comments + webinar channel)

The calendar's comments and the new Webinar / event channel need one change in Supabase.
Until it's run, the calendar keeps working; the Comments panel just says it isn't switched on yet.

1. Open the Supabase project (zaeynvsnevbvzhrrrguj) and go to **SQL Editor > New query**.
2. Paste everything in the box below and click **Run**.
3. Reload the calendar. Open any item and post a test comment.

```sql
-- 1) Comments: one row per message, tied to a calendar item
create table if not exists public.comments (
  id uuid primary key default gen_random_uuid(),
  send_id text not null,
  who text not null default 'Someone' check (char_length(who) <= 40),
  body text not null check (char_length(body) between 1 and 1000),
  at timestamptz not null default now()
);
create index if not exists comments_send_id_idx on public.comments (send_id, at);

alter table public.comments enable row level security;
drop policy if exists "Anyone can read comments" on public.comments;
create policy "Anyone can read comments" on public.comments for select to anon, authenticated using (true);
drop policy if exists "Anyone can add comments" on public.comments;
create policy "Anyone can add comments" on public.comments for insert to anon, authenticated with check (true);
grant select, insert on public.comments to anon, authenticated;

-- Live updates, so new comments show up for everyone without a reload
do $$ begin
  alter publication supabase_realtime add table public.comments;
exception when duplicate_object then null; end $$;

-- 2) Allow "webinar" as a channel on calendar items
do $$ declare c record; begin
  for c in select conname from pg_constraint
    where conrelid = 'public.sends'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%channel%'
  loop
    execute format('alter table public.sends drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.sends add constraint sends_channel_check
  check (channel in ('email','webinar','linkedin','web','dsc','other'));
```

Comments can be added and read by anyone with the calendar link (same as the calendar itself). They can't be edited or deleted from the page.
