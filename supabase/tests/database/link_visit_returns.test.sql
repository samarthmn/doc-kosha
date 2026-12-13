begin;

select plan(31);

-- Review round 1 (F2, ruling R24; G5). A visit whose alert went out ends:
-- the viewer's next event after it starts a new visit with its own alert job,
-- held by the hourly limits. Whether an alert may go out is decided in one
-- place, one claim at a time per link. Everything rolls back.

insert into auth.users (
  instance_id,
  id,
  aud,
  role,
  email,
  encrypted_password,
  email_confirmed_at,
  raw_app_meta_data,
  raw_user_meta_data,
  created_at,
  updated_at,
  confirmation_token,
  email_change,
  email_change_token_new,
  recovery_token
)
values (
  '00000000-0000-0000-0000-000000000000',
  '7c000000-0000-4000-8000-000000000001',
  'authenticated',
  'authenticated',
  'link-visit-returns-owner@example.test',
  '',
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{}'::jsonb,
  now(),
  now(),
  '',
  '',
  '',
  ''
);

insert into public.workspaces (id, name, created_by)
values (
  '7c000000-0000-4000-8000-000000000002',
  'Link Visit Returns Test',
  '7c000000-0000-4000-8000-000000000001'
);

insert into public.documents (
  id,
  workspace_id,
  created_by,
  title,
  file_type,
  storage_path,
  size_bytes
)
values (
  '7c000000-0000-4000-8000-000000000011',
  '7c000000-0000-4000-8000-000000000002',
  '7c000000-0000-4000-8000-000000000001',
  'Deck.pdf',
  'pdf',
  'link-visit-returns-test/deck.pdf',
  10
);

-- Three document links with alerts on: one for the visits below, one for the
-- hourly cap and one for the daily cap.
insert into public.links (
  id,
  workspace_id,
  document_id,
  created_by,
  name,
  email_notify,
  email_verification,
  collect_email_for_analytics
)
select
  link_id,
  '7c000000-0000-4000-8000-000000000002',
  '7c000000-0000-4000-8000-000000000011',
  '7c000000-0000-4000-8000-000000000001',
  link_name,
  true,
  false,
  false
from (
  values
    ('7c000000-0000-4000-8000-000000000021'::uuid, 'Returns'),
    ('7c000000-0000-4000-8000-000000000022'::uuid, 'Hourly cap'),
    ('7c000000-0000-4000-8000-000000000023'::uuid, 'Daily cap')
) as fixture(link_id, link_name);

-- One event of a visit on the returns link.
create function pg_temp.record_event(
  p_session text,
  p_viewer text,
  p_at timestamptz,
  p_duration_ms bigint default 0
)
returns uuid
language sql
as $$
  select public.record_link_visit_activity(
    p_workspace_id => '7c000000-0000-4000-8000-000000000002',
    p_link_id => '7c000000-0000-4000-8000-000000000021',
    p_resource_type => 'document',
    p_session_id => p_session,
    p_viewer_key_hash => repeat(p_viewer, 64),
    p_duration_ms => p_duration_ms,
    p_at => p_at,
    p_alert_due_at => p_at + interval '2 minutes',
    p_document_id => '7c000000-0000-4000-8000-000000000011'
  )
$$;

create function pg_temp.visit(p_session text, p_number integer)
returns public.link_visits
language sql
as $$
  select v.*
  from public.link_visits v
  where v.link_id = '7c000000-0000-4000-8000-000000000021'
    and v.session_id = p_session
    and v.visit_number = p_number
$$;

-- Who may claim an alert ----------------------------------------------------

select has_function(
  'public',
  'claim_link_visit_alert',
  array['uuid', 'timestamp with time zone', 'timestamp with time zone'],
  'the alert claim exists'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.claim_link_visit_alert(uuid,timestamptz,timestamptz)',
    'execute'
  )
  and not has_function_privilege(
    'authenticated',
    'public.claim_link_visit_alert(uuid,timestamptz,timestamptz)',
    'execute'
  )
  and has_function_privilege(
    'service_role',
    'public.claim_link_visit_alert(uuid,timestamptz,timestamptz)',
    'execute'
  ),
  'only the server role can claim an alert'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.record_link_visit_activity(uuid,uuid,public.resource_type,text,text,bigint,timestamptz,timestamptz,text,uuid)',
    'execute'
  )
  and not has_function_privilege(
    'authenticated',
    'public.record_link_visit_activity(uuid,uuid,public.resource_type,text,text,bigint,timestamptz,timestamptz,text,uuid)',
    'execute'
  )
  and has_function_privilege(
    'service_role',
    'public.record_link_visit_activity(uuid,uuid,public.resource_type,text,text,bigint,timestamptz,timestamptz,text,uuid)',
    'execute'
  ),
  'the visit recorder stays server-only'
);

set local role anon;

select throws_ok(
  $$
    select public.claim_link_visit_alert(
      gen_random_uuid(),
      now(),
      now()
    )
  $$,
  '42501',
  null,
  'anon cannot claim an alert'
);

reset role;

select has_column(
  'public',
  'link_visits',
  'visit_number',
  'a session can hold several visits, numbered'
);

select has_column(
  'public',
  'link_visits',
  'alert_claimed_at',
  'a visit records when its alert was claimed'
);

-- A viewer comes back after the alert went out ------------------------------

-- Viewer a reads from 12:00 to 12:01 (30 seconds of reading).
select pg_temp.record_event('tab-one', 'a', '2026-12-12 12:00:00+00');
select pg_temp.record_event('tab-one', 'a', '2026-12-12 12:01:00+00', 30000);

select is(
  public.claim_link_visit_alert(
    (pg_temp.visit('tab-one', 1)).id,
    '2026-12-12 12:03:30+00',
    '2026-12-12 12:01:00+00'
  ),
  'claimed',
  'a quiet visit claims its alert'
);

-- The alert goes out.
update public.link_visits
set alert_sent_at = '2026-12-12 12:03:31+00'
where id = (pg_temp.visit('tab-one', 1)).id;

-- The same tab, half an hour later: 20 more seconds of reading.
select pg_temp.record_event('tab-one', 'a', '2026-12-12 12:30:00+00', 20000);

select is(
  (
    select count(*)::integer
    from public.link_visits
    where link_id = '7c000000-0000-4000-8000-000000000021'
      and session_id = 'tab-one'
  ),
  2,
  'a return after the quiet period, once the alert went out, starts a new visit'
);

select ok(
  (
    select
      v.visit_number = 2
      and v.started_at = '2026-12-12 12:30:00+00'
      and v.last_seen_at = '2026-12-12 12:30:00+00'
      and v.reading_ms = 20000
      and v.viewer_key_hash = repeat('a', 64)
      and v.alert_claimed_at is null
      and v.alert_sent_at is null
    from pg_temp.visit('tab-one', 2) v
  ),
  'the reading after the alert is counted in the new visit'
);

select ok(
  (
    select
      v.reading_ms = 30000
      and v.last_seen_at = '2026-12-12 12:01:00+00'
      and v.alert_claimed_at = '2026-12-12 12:03:30+00'
    from pg_temp.visit('tab-one', 1) v
  ),
  'the alerted visit keeps what its alert reported'
);

select ok(
  (
    select
      j.status = 'queued'
      and j.scheduled_for = '2026-12-12 12:32:00+00'
      and j.payload ->> 'visitId' = (pg_temp.visit('tab-one', 2)).id::text
    from public.lifecycle_email_jobs j
    where j.dedupe_key =
      'view-alert:7c000000-0000-4000-8000-000000000021:tab-one:2'
  ),
  'the new visit queues its own alert under its own dedupe key'
);

select is(
  public.claim_link_visit_alert(
    (pg_temp.visit('tab-one', 2)).id,
    '2026-12-12 12:32:30+00',
    '2026-12-12 12:30:00+00'
  ),
  'viewer_limit',
  'a return within the hour is held by the viewer limit'
);

select ok(
  (pg_temp.visit('tab-one', 2)).alert_claimed_at is null,
  'a held alert claims nothing'
);

-- A viewer comes back before the alert went out -----------------------------

select pg_temp.record_event('tab-two', 'b', '2026-12-12 13:00:00+00');
select pg_temp.record_event('tab-two', 'b', '2026-12-12 13:10:00+00', 15000);

select ok(
  (
    select
      count(*) = 1
      and min(v.visit_number) = 1
      and sum(v.reading_ms) = 15000
      and max(v.last_seen_at) = '2026-12-12 13:10:00+00'
    from public.link_visits v
    where v.link_id = '7c000000-0000-4000-8000-000000000021'
      and v.session_id = 'tab-two'
  )
  and (
    select count(*) = 1
    from public.lifecycle_email_jobs j
    where j.dedupe_key like
      'view-alert:7c000000-0000-4000-8000-000000000021:tab-two%'
  ),
  'a return before the alert went out stays in the same visit'
);

-- After a held alert, a later return is a new visit again -------------------

-- The queue finished the held alert as skipped.
update public.lifecycle_email_jobs
set status = 'skipped'
where dedupe_key = 'view-alert:7c000000-0000-4000-8000-000000000021:tab-one:2';

select pg_temp.record_event('tab-one', 'a', '2026-12-12 14:00:00+00');

select ok(
  (pg_temp.visit('tab-one', 3)).started_at = '2026-12-12 14:00:00+00'
  and exists (
    select 1
    from public.lifecycle_email_jobs j
    where j.dedupe_key =
      'view-alert:7c000000-0000-4000-8000-000000000021:tab-one:3'
  ),
  'after a held alert, a return after the quiet period starts another visit'
);

select is(
  public.claim_link_visit_alert(
    (pg_temp.visit('tab-one', 3)).id,
    '2026-12-12 14:02:30+00',
    '2026-12-12 14:00:00+00'
  ),
  'claimed',
  'past the hour the same viewer is alerted again'
);

-- A visit alerted at its four-hour cap, while still active ------------------

select pg_temp.record_event('long-tab', 'c', '2026-12-12 10:00:00+00');
select pg_temp.record_event('long-tab', 'c', '2026-12-12 13:59:30+00', 60000);

select is(
  public.claim_link_visit_alert(
    (pg_temp.visit('long-tab', 1)).id,
    '2026-12-12 14:00:00+00',
    '2026-12-12 13:59:30+00'
  ),
  'claimed',
  'a visit at its four-hour cap claims its alert while still active'
);

select pg_temp.record_event('long-tab', 'c', '2026-12-12 14:00:20+00', 20000);

select ok(
  (pg_temp.visit('long-tab', 1)).reading_ms = 60000
  and (pg_temp.visit('long-tab', 2)).reading_ms = 20000
  and (pg_temp.visit('long-tab', 2)).started_at = '2026-12-12 14:00:20+00',
  'reading after an alert claimed mid-visit goes to a new visit'
);

-- What a claim decides --------------------------------------------------------

select is(
  public.claim_link_visit_alert(gen_random_uuid(), now(), now()),
  'missing',
  'a visit that is gone claims nothing'
);

select is(
  public.claim_link_visit_alert(
    (pg_temp.visit('tab-two', 1)).id,
    '2026-12-12 13:12:30+00',
    '2026-12-12 13:05:00+00'
  ),
  'active',
  'a visit seen again since the caller looked is still active'
);

select is(
  public.claim_link_visit_alert(
    (pg_temp.visit('tab-two', 1)).id,
    '2026-12-12 13:12:30+00',
    '2026-12-12 13:10:00+00'
  ),
  'claimed',
  'another viewer on the same link is not held by the first viewer''s alert'
);

select ok(
  public.claim_link_visit_alert(
    (pg_temp.visit('tab-one', 1)).id,
    '2026-12-12 12:40:00+00',
    '2026-12-12 12:01:00+00'
  ) = 'claimed'
  and (pg_temp.visit('tab-one', 1)).alert_claimed_at = '2026-12-12 12:03:30+00',
  'a retry may claim its own visit again and keeps the first claim time'
);

insert into public.link_visits (
  workspace_id,
  link_id,
  resource_type,
  session_id,
  viewer_key_hash,
  started_at,
  last_seen_at
)
values (
  '7c000000-0000-4000-8000-000000000002',
  '7c000000-0000-4000-8000-000000000021',
  'document',
  'micro',
  repeat('d', 64),
  '2026-12-12 13:19:00+00',
  '2026-12-12 13:20:00.123456+00'
);

select is(
  public.claim_link_visit_alert(
    (pg_temp.visit('micro', 1)).id,
    '2026-12-12 13:22:30+00',
    '2026-12-12 13:20:00.123+00'
  ),
  'claimed',
  'a last-seen time read back in milliseconds is not taken for new activity'
);

-- Viewer a again, in another tab: visit 3 was claimed at 14:02:30.
select pg_temp.record_event('tab-three', 'a', '2026-12-12 15:00:00+00');

select is(
  public.claim_link_visit_alert(
    (pg_temp.visit('tab-three', 1)).id,
    '2026-12-12 15:02:29+00',
    '2026-12-12 15:00:00+00'
  ),
  'viewer_limit',
  'a second before the hour is up the viewer is still held'
);

select is(
  public.claim_link_visit_alert(
    (pg_temp.visit('tab-three', 1)).id,
    '2026-12-12 15:02:30+00',
    '2026-12-12 15:00:00+00'
  ),
  'claimed',
  'the viewer limit ends one hour after the last alert'
);

-- The link caps ---------------------------------------------------------------

-- 49 alerts on the hourly-cap link in the hour before 13:00: 25 claimed, 24
-- sent (an alert sent counts as well).
insert into public.link_visits (
  workspace_id,
  link_id,
  resource_type,
  session_id,
  viewer_key_hash,
  started_at,
  last_seen_at,
  alert_claimed_at,
  alert_sent_at
)
select
  '7c000000-0000-4000-8000-000000000002',
  '7c000000-0000-4000-8000-000000000022',
  'document',
  'hour-' || i,
  encode(sha256(convert_to('hour-' || i, 'UTF8')), 'hex'),
  '2026-12-12 12:20:00+00',
  '2026-12-12 12:25:00+00',
  case when i <= 25 then '2026-12-12 12:30:00+00'::timestamptz end,
  case when i > 25 then '2026-12-12 12:40:00+00'::timestamptz end
from generate_series(1, 49) as i;

insert into public.link_visits (
  workspace_id,
  link_id,
  resource_type,
  session_id,
  viewer_key_hash,
  started_at,
  last_seen_at
)
select
  '7c000000-0000-4000-8000-000000000002',
  link_id,
  'document',
  session_id,
  encode(sha256(convert_to(session_id, 'UTF8')), 'hex'),
  '2026-12-12 12:50:00+00',
  '2026-12-12 12:55:00+00'
from (
  values
    ('7c000000-0000-4000-8000-000000000022'::uuid, 'hour-x'),
    ('7c000000-0000-4000-8000-000000000022'::uuid, 'hour-y'),
    ('7c000000-0000-4000-8000-000000000023'::uuid, 'day-x')
) as fixture(link_id, session_id);

select is(
  public.claim_link_visit_alert(
    (
      select id from public.link_visits
      where link_id = '7c000000-0000-4000-8000-000000000022'
        and session_id = 'hour-x'
    ),
    '2026-12-12 13:00:00+00',
    '2026-12-12 12:55:00+00'
  ),
  'claimed',
  'the 50th alert of the hour on one link is allowed'
);

select is(
  public.claim_link_visit_alert(
    (
      select id from public.link_visits
      where link_id = '7c000000-0000-4000-8000-000000000022'
        and session_id = 'hour-y'
    ),
    '2026-12-12 13:00:00+00',
    '2026-12-12 12:55:00+00'
  ),
  'link_hour_limit',
  'the 51st alert within an hour on one link is held'
);

-- 200 alerts on the daily-cap link since midnight, none in the last hour.
insert into public.link_visits (
  workspace_id,
  link_id,
  resource_type,
  session_id,
  viewer_key_hash,
  started_at,
  last_seen_at,
  alert_claimed_at
)
select
  '7c000000-0000-4000-8000-000000000002',
  '7c000000-0000-4000-8000-000000000023',
  'document',
  'day-' || i,
  encode(sha256(convert_to('day-' || i, 'UTF8')), 'hex'),
  '2026-12-12 00:00:00+00',
  '2026-12-12 00:00:00+00',
  '2026-12-12 00:00:00+00'::timestamptz + make_interval(mins => i)
from generate_series(1, 200) as i;

select is(
  public.claim_link_visit_alert(
    (
      select id from public.link_visits
      where link_id = '7c000000-0000-4000-8000-000000000023'
        and session_id = 'day-x'
    ),
    '2026-12-12 13:00:00+00',
    '2026-12-12 12:55:00+00'
  ),
  'link_day_limit',
  'past 200 alerts in a day on one link the alert is held'
);

-- One at a time ---------------------------------------------------------------

select ok(
  exists (
    select 1
    from pg_locks l
    where l.locktype = 'advisory'
      and l.pid = pg_backend_pid()
      and l.granted
      and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended(
        'link_visit_alert:7c000000-0000-4000-8000-000000000021',
        0
      )
  ),
  'a claim holds its link''s claim lock until its transaction ends'
);

select ok(
  exists (
    select 1
    from pg_locks l
    where l.locktype = 'advisory'
      and l.pid = pg_backend_pid()
      and l.granted
      and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended(
        'link_visit:7c000000-0000-4000-8000-000000000021:tab-one',
        0
      )
  ),
  'the events of one session are recorded one at a time'
);

select throws_ok(
  $$
    insert into public.link_visits (
      workspace_id, link_id, resource_type, session_id, viewer_key_hash,
      visit_number
    )
    values (
      '7c000000-0000-4000-8000-000000000002',
      '7c000000-0000-4000-8000-000000000021',
      'document',
      'tab-one',
      repeat('a', 64),
      1
    )
  $$,
  '23505',
  null,
  'a session holds each visit number once'
);

select * from finish();

rollback;
