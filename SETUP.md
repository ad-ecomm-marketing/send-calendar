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

## D. Requests

Adds the "Make a request" form, the Requests list, and approve/decline.
Anyone can propose. Only the names in the `approvers` setting can approve or decline
(this is matched on the name people use on the calendar, so it is a courtesy lock, not a security lock).
New proposals email the same people as comments do, through the notifier in step C.

```sql
begin;

create table if not exists public.proposals (
  id text primary key,
  title text not null,
  req_type text not null default 'Email',
  requestor text not null default 'Someone',
  summary text not null default '',
  aud text not null default 'mpart',
  aud_label text not null default '',
  target_date date,
  status text not null default 'new',
  decided_by text,
  decided_at timestamptz,
  send_id text,
  at timestamptz not null default now()
);
alter table public.proposals enable row level security;
drop policy if exists "Anyone can read proposals" on public.proposals;
create policy "Anyone can read proposals" on public.proposals for select to anon, authenticated using (true);
grant select on public.proposals to anon, authenticated;
do $$ begin
  alter publication supabase_realtime add table public.proposals;
exception when duplicate_object then null; end $$;

insert into public.calendar_settings (key, value) values ('approvers', 'Dillon, Caroline')
  on conflict (key) do nothing;

create or replace function public.calendar_approvers() returns text
language sql stable security definer set search_path = public as $$
  select coalesce((select value from calendar_settings where key = 'approvers'), '');
$$;

create or replace function public.add_proposal(
  p_title text, p_type text, p_who text, p_summary text, p_aud text, p_date text,
  p_aud_label text default '', p_code text default ''
) returns public.proposals
language plpgsql security definer set search_path = public as $$
declare r public.proposals;
begin
  if not code_ok(p_code) then raise exception 'bad_code'; end if;
  if coalesce(trim(p_title), '') = '' then raise exception 'missing title'; end if;
  insert into proposals (id, title, req_type, requestor, summary, aud, aud_label, target_date)
  values ('pr' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 14), left(trim(p_title), 120),
    left(coalesce(nullif(trim(p_type), ''), 'Other'), 60), left(coalesce(nullif(trim(p_who), ''), 'Someone'), 40),
    left(coalesce(p_summary, ''), 2000), coalesce(nullif(p_aud, ''), 'mpart'), left(coalesce(p_aud_label, ''), 60),
    nullif(p_date, '')::date)
  returning * into r;
  insert into changes (at, who, detail) values (now(), r.requestor, 'made a request: “' || r.title || '”');
  return r;
end $$;

create or replace function public.decide_proposal(
  p_id text, p_status text, p_who text, p_code text default ''
) returns public.proposals
language plpgsql security definer set search_path = public as $$
declare r public.proposals; ok boolean; sid text; ch text;
begin
  if not code_ok(p_code) then raise exception 'bad_code'; end if;
  select exists (
    select 1 from unnest(string_to_array(calendar_approvers(), ',')) a where lower(trim(a)) = lower(trim(coalesce(p_who, ''))) and trim(a) <> ''
  ) into ok;
  if not ok then raise exception 'not_approver'; end if;
  if p_status not in ('new', 'approved', 'declined') then raise exception 'bad status'; end if;
  select * into r from proposals where id = p_id for update;
  if not found then raise exception 'unknown proposal'; end if;
  if r.status = 'approved' then return r; end if;  -- already on the calendar; edit or delete it there
  if p_status = 'approved' then
    if r.target_date is null then raise exception 'needs_date'; end if;
    sid := 'n' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 14);
    ch := case when r.req_type ilike '%webinar%' then 'webinar' when r.req_type ilike '%linkedin%' then 'linkedin'
               when r.req_type ilike '%landing%' then 'web' when r.req_type ilike '%email%' or r.req_type ilike '%newsletter%' then 'email'
               else 'other' end;
    insert into sends (id, "date", aud, title, note, sort, status, channel, divisions, kk_status, owner, updated_at, updated_by)
    values (sid, r.target_date, r.aud, r.title, left(r.summary, 4000), 0, 'planned', ch, 'all', '', r.requestor, now(), left(p_who, 40));
    update proposals set status = 'approved', decided_by = left(p_who, 40), decided_at = now(), send_id = sid where id = p_id returning * into r;
    insert into changes (at, who, detail) values (now(), left(p_who, 40), 'approved the request “' || r.title || '” and added it on ' || to_char(r.target_date, 'Dy Mon FMDD'));
  else
    update proposals set status = p_status, decided_by = case when p_status = 'new' then null else left(p_who, 40) end,
      decided_at = case when p_status = 'new' then null else now() end where id = p_id returning * into r;
    insert into changes (at, who, detail) values (now(), left(p_who, 40),
      case when p_status = 'declined' then 'declined' else 'reopened' end || ' the request “' || r.title || '”');
  end if;
  return r;
end $$;

-- Comments also work on proposals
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
  if t is null then select title into t from proposals where id = p_send_id; end if;
  if t is null then raise exception 'unknown item'; end if;
  insert into comments (send_id, who, body) values (p_send_id, left(coalesce(nullif(trim(p_who), ''), 'Someone'), 40), b) returning * into c;
  insert into changes (at, who, detail) values (now(), c.who,
    'commented on “' || t || '”: ' || case when char_length(b) > 120 then left(b, 120) || '…' else b end);
  return c;
end $$;

create or replace function public.notify_comment() returns trigger
language plpgsql security definer set search_path = public as $$
declare u text; t text; d date;
begin
  select decrypted_secret into u from vault.decrypted_secrets where name = 'notify_webhook_url' limit 1;
  if coalesce(u, '') = '' then return new; end if;
  select title, "date" into t, d from sends where id = new.send_id;
  if t is null then select title, target_date into t, d from proposals where id = new.send_id; end if;
  perform net.http_post(
    url := u,
    headers := jsonb_build_object('Content-Type', 'application/json'),
    body := jsonb_build_object('who', new.who, 'body', new.body, 'title', coalesce(t, 'a calendar item'),
      'date', coalesce(to_char(d, 'Dy Mon FMDD'), ''), 'send_id', new.send_id),
    timeout_milliseconds := 20000
  );
  return new;
exception when others then
  return new;
end $$;

create or replace function public.notify_proposal() returns trigger
language plpgsql security definer set search_path = public as $$
declare u text;
begin
  select decrypted_secret into u from vault.decrypted_secrets where name = 'notify_webhook_url' limit 1;
  if coalesce(u, '') = '' then return new; end if;
  perform net.http_post(
    url := u,
    headers := jsonb_build_object('Content-Type', 'application/json'),
    body := jsonb_build_object('kind', 'proposal', 'who', new.requestor, 'title', new.title, 'body', new.summary,
      'req_type', new.req_type, 'audience', coalesce(nullif(new.aud_label, ''), new.aud),
      'date', coalesce(to_char(new.target_date, 'Dy Mon FMDD, YYYY'), ''), 'send_id', new.id),
    timeout_milliseconds := 20000
  );
  return new;
exception when others then
  return new;  -- a notification problem must never block the proposal itself
end $$;

drop trigger if exists proposals_notify on public.proposals;
create trigger proposals_notify after insert on public.proposals
  for each row execute function public.notify_proposal();

grant execute on function public.calendar_approvers(),
  public.add_proposal(text, text, text, text, text, text, text, text),
  public.decide_proposal(text, text, text, text) to anon, authenticated;

notify pgrst, 'reload schema';
commit;
```

To change who can approve, run this with the new names:

```sql
update public.calendar_settings set value = 'Dillon, Caroline' where key = 'approvers';
```

## E. Monday rundown email

Every Monday at 8:00 AM Eastern (9:00 AM during daylight saving time), the database emails a ready-to-paste
summary of the week: what is going out, no-send days, and which drafts are due for review.
It goes only to the address in the notifier script's `RUNDOWN_TO` line. The same text is available any time
from the "Copy Monday rundown" link on the calendar.

```sql
begin;
create extension if not exists pg_cron with schema pg_catalog;

-- A draft-for-review date can be moved by hand; empty means automatic (two business days before the send)
alter table public.sends add column if not exists draft_date date;

create or replace function public.biz_before(d date, n integer) returns date
language plpgsql stable set search_path = public as $$
declare x date := d; togo integer := n;
begin
  while togo > 0 loop
    x := x - 1;
    if extract(isodow from x) < 6 and not exists (select 1 from sends where "date" = x and aud = 'holiday') then togo := togo - 1; end if;
  end loop;
  return x;
end $$;

create or replace function public.aud_name(k text) returns text
language sql immutable as $$
  select case k when 'nonad' then 'Non-AD Supplier Prospects' when 'adsup' then 'AD Supplier Prospects'
    when 'suppliers' then 'Supplier Participants' when 'mprosp' then 'Member Prospects'
    when 'mpart' then 'Member Participants' when 'members' then 'Member Participants'
    when 'sprov' then 'Service Providers' when 'assoc' then 'AD Associates'
    when 'public' then 'Public / LinkedIn followers' else '' end;
$$;

create or replace function public.draft_due(d date, moved date) returns date
language sql stable set search_path = public as $$
  select case when moved is not null and moved < d then moved else biz_before(d, 2) end;
$$;

create or replace function public.set_draft_date(
  p_id text, p_date text, p_who text default 'Someone', p_code text default ''
) returns void
language plpgsql security definer set search_path = public as $$
declare t text; d date; nd date;
begin
  if not code_ok(p_code) then raise exception 'bad_code'; end if;
  select title, "date" into t, d from sends where id = p_id;
  if t is null then raise exception 'unknown item'; end if;
  nd := nullif(p_date, '')::date;
  if nd is not null and nd >= d then raise exception 'draft_after_send'; end if;
  update sends set draft_date = nd, updated_at = now(), updated_by = left(coalesce(p_who, ''), 40) where id = p_id;
  insert into changes (at, who, detail) values (now(), left(coalesce(nullif(p_who, ''), 'Someone'), 40),
    case when nd is null then 'reset the draft review date for “' || t || '”'
         else 'moved the draft review for “' || t || '” to ' || to_char(nd, 'Dy Mon FMDD') end);
end $$;
grant execute on function public.set_draft_date(text, text, text, text) to anon, authenticated;

-- Moving a send to a new date puts its draft back on the automatic date
create or replace function public.reset_draft_on_move() returns trigger
language plpgsql as $$
begin
  if new.draft_date is not distinct from old.draft_date then new.draft_date := null; end if;
  return new;
end $$;
drop trigger if exists sends_reset_draft on public.sends;
create trigger sends_reset_draft before update on public.sends
  for each row when (old."date" is distinct from new."date") execute function public.reset_draft_on_move();

create or replace function public.send_rundown() returns text
language plpgsql security definer set search_path = public as $$
declare u text; mon date := date_trunc('week', (now() at time zone 'America/New_York'))::date; sun date; t text; r record; n integer := 0; bits text; ch text; lastd date;
begin
  sun := mon + 6;
  t := 'Team' || E'\n\n' || 'Below you will find the details for our eCommerce communications for the week of ' || to_char(mon, 'FMMM/FMDD') || '.'
    || E'\n\n' || 'Please let me know if you have any changes or updates for the week by noon today.';
  for r in select * from sends where "date" between mon and sun order by "date", (aud in ('blackout', 'holiday')) desc, sort, title loop
    n := n + 1;
    if lastd is distinct from r."date" then t := t || E'\n'; lastd := r."date"; end if;
    ch := case when r.aud = 'event' or r.channel = 'webinar' then 'Webinar / event' when r.channel = 'linkedin' then 'LinkedIn'
               when r.channel = 'web' then 'Website' when r.channel = 'dsc' then 'DSC post' when r.channel = 'other' then 'Other' else '' end;
    bits := concat_ws(', ', nullif(aud_name(r.aud), ''), nullif(ch, ''));
    t := t || E'\n• ' || to_char(r."date", 'FMDay FMMM/FMDD') || ' – ' ||
      case when r.aud = 'blackout' then 'No sends (' || r.title || ')' when r.aud = 'holiday' then r.title || ' (holiday)'
           else r.title || case when bits <> '' then ' (' || bits || ')' else '' end end;
  end loop;
  if n = 0 then t := t || E'\n\n• Nothing scheduled this week'; end if;
  n := 0;
  for r in select s.*, draft_due(s."date", s.draft_date) as due from sends s
           where s.channel = 'email' and s.aud not in ('event', 'blackout', 'holiday') and s.status in ('planned', 'drafting')
             and s."date" >= mon and draft_due(s."date", s.draft_date) between mon and sun
           order by draft_due(s."date", s.draft_date), s."date", s.title loop
    if n = 0 then t := t || E'\n\n' || 'Drafts due for review this week:'; end if;
    n := n + 1;
    t := t || E'\n• ' || to_char(r.due, 'FMDay FMMM/FMDD') || ' – ' || r.title || ' (sends ' || to_char(r."date", 'FMDay FMMM/FMDD') || ')';
  end loop;
  t := t || E'\n\nFull calendar: ' || coalesce((select value from calendar_settings where key = 'calendar_url'), 'https://ad-ecomm-marketing.github.io/send-calendar/');
  select decrypted_secret into u from vault.decrypted_secrets where name = 'notify_webhook_url' limit 1;
  if coalesce(u, '') <> '' then
    perform net.http_post(
      url := u,
      headers := jsonb_build_object('Content-Type', 'application/json'),
      body := jsonb_build_object('kind', 'rundown',
        'title', 'Monday rundown: week of ' || to_char(mon, 'FMMM/FMDD'),
        'body', 'Copy and paste the message below:' || E'\n\n' || t),
      timeout_milliseconds := 20000
    );
  end if;
  return t;
end $$;

revoke execute on function public.send_rundown() from public, anon, authenticated;

select cron.unschedule(jobid) from cron.job where jobname = 'monday-rundown';
select cron.schedule('monday-rundown', '0 13 * * 1', 'select public.send_rundown()');
commit;
```

To stop the Monday email:

```sql
select cron.unschedule(jobid) from cron.job where jobname = 'monday-rundown';
```
