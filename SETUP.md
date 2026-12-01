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

Sends an email each time someone comments. The commenter doesn't get their own comment.

It needs three things, all stored in Supabase (never in this repo, which is public):

1. **A Resend account and API key** (resend.com, free). Save the key in Supabase under
   **Project Settings > Vault > Add new secret**, with the name `resend_api_key`.
2. **Who gets the emails**, as `Name=email` pairs. The name must match the name that person uses on the calendar.
3. **The From address.** Until a domain is verified in Resend, it has to stay `onboarding@resend.dev`,
   and Resend will only deliver to the email address the Resend account was created with.
   To email anyone else, verify a domain in Resend (needs DNS records from IT), then change `notify_from`.

Run this once (edit the recipients line first):

```sql
begin;
create extension if not exists pg_net;

insert into public.calendar_settings (key, value) values ('notify_to', 'Name=person@example.com, Other Name=other@example.com')
  on conflict (key) do update set value = excluded.value;
insert into public.calendar_settings (key, value) values ('notify_from', 'Send Calendar <onboarding@resend.dev>')
  on conflict (key) do nothing;
insert into public.calendar_settings (key, value) values ('calendar_url', 'https://ad-ecomm-marketing.github.io/send-calendar/')
  on conflict (key) do nothing;

create or replace function public.notify_comment() returns trigger
language plpgsql security definer set search_path = public as $$
declare k text; tos text; frm text; base text; t text; d date; entry text; nm text; em text; rcpt text[] := '{}';
begin
  select decrypted_secret into k from vault.decrypted_secrets where name = 'resend_api_key' limit 1;
  select value into tos from calendar_settings where key = 'notify_to';
  if coalesce(k, '') = '' or coalesce(tos, '') = '' then return new; end if;
  select value into frm from calendar_settings where key = 'notify_from';
  select value into base from calendar_settings where key = 'calendar_url';
  select title, "date" into t, d from sends where id = new.send_id;
  foreach entry in array string_to_array(tos, ',') loop
    if position('=' in entry) > 0 then nm := trim(split_part(entry, '=', 1)); em := trim(split_part(entry, '=', 2));
    else nm := ''; em := trim(entry); end if;
    if em <> '' and lower(nm) is distinct from lower(trim(new.who)) then rcpt := rcpt || em; end if;
  end loop;
  if array_length(rcpt, 1) is null then return new; end if;
  perform net.http_post(
    url := 'https://api.resend.com/emails',
    headers := jsonb_build_object('Authorization', 'Bearer ' || k, 'Content-Type', 'application/json'),
    body := jsonb_build_object(
      'from', coalesce(frm, 'Send Calendar <onboarding@resend.dev>'),
      'to', to_jsonb(rcpt),
      'subject', new.who || ' commented on ' || coalesce(t, 'a calendar item'),
      'text', new.who || ' commented on "' || coalesce(t, 'a calendar item') || '"'
        || coalesce(' (' || to_char(d, 'Dy Mon FMDD') || ')', '') || ':' || chr(10) || chr(10)
        || new.body || chr(10) || chr(10)
        || 'Open it: ' || coalesce(base, '') || '#item=' || new.send_id
    )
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

To change who gets emails later, run only the `notify_to` line with the new list. To pause emails, run:

```sql
delete from public.calendar_settings where key = 'notify_to';
```
