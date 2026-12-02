# One-time database update

The calendar page already works. This update switches on the parts that need the database:

- Comments on each item (and comments showing up in Recent changes)
- An Owner on each item, plus the "Mine" filter
- Topics up to 4,000 characters (today the database cuts them at 300)
- Support for an optional team code (step B)

Nothing in here deletes or rewrites existing calendar items. It is safe to run more than once.

## A. Run the update (2 minutes)

1. Sign in to Supabase and open the project (zaeynvsnevbvzhrrrguj).
2. Go to **SQL Editor > New query**.
3. Paste everything in the box below and click **Run**. You should see "Success. No rows returned."
4. Reload the calendar. Open any item: you should see an Owner box and a working Comments panel.

```sql
begin;

-- 1) Owner on each item, and longer topics
alter table public.sends add column if not exists owner text not null default '';
alter table public.sends alter column note type text;
do $$ declare c record; begin
  for c in select conname from pg_constraint
    where conrelid = 'public.sends'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%note%'
  loop
    execute format('alter table public.sends drop constraint %I', c.conname);
  end loop;
end $$;

-- 2) Comments: one row per message, tied to a calendar item
create table if not exists public.comments (
  id uuid primary key default gen_random_uuid(),
  send_id text not null,
  who text not null default 'Someone',
  body text not null,
  at timestamptz not null default now()
);
create index if not exists comments_send_id_idx on public.comments (send_id, at);
alter table public.comments enable row level security;
drop policy if exists "Anyone can read comments" on public.comments;
create policy "Anyone can read comments" on public.comments for select to anon, authenticated using (true);
drop policy if exists "Anyone can add comments" on public.comments;
grant select on public.comments to anon, authenticated;
do $$ begin
  alter publication supabase_realtime add table public.comments;
exception when duplicate_object then null; end $$;

-- 3) Team code storage (empty until step B). Nobody can read this from the page.
create table if not exists public.calendar_settings (key text primary key, value text not null);
alter table public.calendar_settings enable row level security;
revoke all on public.calendar_settings from anon, authenticated;

create or replace function public.code_ok(p_code text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select value from calendar_settings where key = 'passcode'), '') = ''
      or coalesce(p_code, '') = (select value from calendar_settings where key = 'passcode');
$$;

create or replace function public.calendar_locked() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select value from calendar_settings where key = 'passcode'), '') <> '';
$$;

create or replace function public.check_code(p_code text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if code_ok(p_code) then return true; end if;
  perform pg_sleep(0.5);
  return false;
end $$;

-- 4) Save, delete and comment (these replace save_send_v3 / delete_send for the new page)
create or replace function public.save_send_v4(
  p_id text, p_date text, p_aud text, p_title text,
  p_note text default '', p_sort integer default 0, p_status text default 'planned',
  p_channel text default 'email', p_divisions text default 'all',
  p_kk_status text default '', p_kk_date text default '', p_owner text default '',
  p_who text default 'Someone', p_detail text default '', p_code text default ''
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not code_ok(p_code) then raise exception 'bad_code'; end if;
  if coalesce(trim(p_id), '') = '' or coalesce(trim(p_title), '') = '' then raise exception 'missing id or title'; end if;
  update sends set
    "date" = p_date::date, aud = p_aud, title = left(p_title, 120),
    note = left(coalesce(p_note, ''), 4000), sort = coalesce(p_sort, 0),
    status = coalesce(nullif(p_status, ''), 'planned'), channel = coalesce(nullif(p_channel, ''), 'email'),
    divisions = coalesce(nullif(p_divisions, ''), 'all'), kk_status = coalesce(p_kk_status, ''),
    kk_date = nullif(p_kk_date, '')::date, owner = left(trim(coalesce(p_owner, '')), 40),
    updated_at = now(), updated_by = left(coalesce(p_who, ''), 40)
  where id = p_id;
  if not found then
    insert into sends (id, "date", aud, title, note, sort, status, channel, divisions, kk_status, kk_date, owner, updated_at, updated_by)
    values (p_id, p_date::date, p_aud, left(p_title, 120), left(coalesce(p_note, ''), 4000), coalesce(p_sort, 0),
      coalesce(nullif(p_status, ''), 'planned'), coalesce(nullif(p_channel, ''), 'email'),
      coalesce(nullif(p_divisions, ''), 'all'), coalesce(p_kk_status, ''), nullif(p_kk_date, '')::date,
      left(trim(coalesce(p_owner, '')), 40), now(), left(coalesce(p_who, ''), 40));
  end if;
  if coalesce(p_detail, '') <> '' then
    insert into changes (at, who, detail) values (now(), left(coalesce(nullif(p_who, ''), 'Someone'), 40), left(p_detail, 600));
  end if;
end $$;

create or replace function public.delete_send_v2(
  p_id text, p_who text default 'Someone', p_detail text default '', p_code text default ''
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not code_ok(p_code) then raise exception 'bad_code'; end if;
  delete from sends where id = p_id;
  if coalesce(p_detail, '') <> '' then
    insert into changes (at, who, detail) values (now(), left(coalesce(nullif(p_who, ''), 'Someone'), 40), left(p_detail, 600));
  end if;
end $$;

create or replace function public.add_comment(
  p_send_id text, p_who text, p_body text, p_code text default ''
) returns public.comments
language plpgsql security definer set search_path = public as $$
declare c public.comments; t text; b text;
begin
  if not code_ok(p_code) then raise exception 'bad_code'; end if;
  b := left(trim(coalesce(p_body, '')), 1000);
  if b = '' then raise exception 'empty comment'; end if;
  select title into t from sends where id = p_send_id;
  if t is null then raise exception 'unknown item'; end if;
  insert into comments (send_id, who, body) values (p_send_id, left(coalesce(nullif(trim(p_who), ''), 'Someone'), 40), b) returning * into c;
  insert into changes (at, who, detail) values (now(), c.who,
    'commented on “' || t || '”: ' || case when char_length(b) > 120 then left(b, 120) || '…' else b end);
  return c;
end $$;

grant execute on function public.code_ok(text), public.calendar_locked(), public.check_code(text),
  public.save_send_v4(text, text, text, text, text, integer, text, text, text, text, text, text, text, text, text),
  public.delete_send_v2(text, text, text, text), public.add_comment(text, text, text, text)
  to anon, authenticated;

notify pgrst, 'reload schema';
commit;
```

## B. Optional: turn on a team code

Today anyone who has the calendar link can add, edit or delete items. A team code keeps viewing open but asks for the code once per device before any change or comment.

Only do this after step A, and after the team knows the code. Replace `PICK-A-CODE` with the code you want, then run:

```sql
begin;
insert into public.calendar_settings (key, value) values ('passcode', 'PICK-A-CODE')
  on conflict (key) do update set value = excluded.value;

-- Close the older save/delete routes so the code can't be skipped
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and (p.proname ~ '^save_send' or p.proname ~ '^delete_send')
      and p.proname not in ('save_send_v4', 'delete_send_v2')
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
  end loop;
end $$;
revoke insert, update, delete on public.sends, public.changes, public.comments from anon, authenticated;
notify pgrst, 'reload schema';
commit;
```

Anyone with the calendar already open should reload it after you run this.

To change the code later, run the first `insert` line again with the new code. To turn the code off:

```sql
delete from public.calendar_settings where key = 'passcode';
```

## C. Email notifications for comments

Each new comment emails the people on a list, sent from a Gmail account through a small Google Apps Script.
People don't get their own comments, unless their name is in the script's `COPY_SELF` list. Nothing private lives in this repo (it is public):
the recipient list is inside the script, and the script's web address is in Supabase Vault.

How it fits together:

1. Someone comments on the calendar.
2. A database trigger (`comments_notify`) posts the comment to the script's web address,
   which is stored in Supabase Vault as `notify_webhook_url`.
3. The script (Google Apps Script project "Send Calendar comment notifier") emails everyone in its `NOTIFY_TO` list.
   It ignores any recipients sent to it and stops at 60 emails a day.

**To change who gets emails:** open the script at script.google.com, edit the `NOTIFY_TO` line
(`Name=email` pairs separated by commas; the name must match the name that person uses on the calendar), then
**Deploy > Manage deployments > pencil icon > Version: New version > Deploy**. The web address stays the same.

**To pause emails:** in Supabase, Integrations > Vault, delete the `notify_webhook_url` secret.

**To set this up from scratch:** create an Apps Script project with the code in `notifier/Code.gs`,
deploy it as a web app (Execute as: Me, Who has access: Anyone), save the web app URL in Vault as
`notify_webhook_url`, then run:

```sql
begin;
create extension if not exists pg_net;

create or replace function public.notify_comment() returns trigger
language plpgsql security definer set search_path = public as $$
declare u text; t text; d date;
begin
  select decrypted_secret into u from vault.decrypted_secrets where name = 'notify_webhook_url' limit 1;
  if coalesce(u, '') = '' then return new; end if;
  select title, "date" into t, d from sends where id = new.send_id;
  perform net.http_post(
    url := u,
    headers := jsonb_build_object('Content-Type', 'application/json'),
    body := jsonb_build_object('who', new.who, 'body', new.body, 'title', coalesce(t, 'a calendar item'),
      'date', coalesce(to_char(d, 'Dy Mon FMDD'), ''), 'send_id', new.send_id),
    timeout_milliseconds := 20000
  );
  return new;
exception when others then
  return new;  -- a notification problem must never block the comment itself
end $$;

drop trigger if exists comments_notify on public.comments;
create trigger comments_notify after insert on public.comments
  for each row execute function public.notify_comment();
commit;
```
