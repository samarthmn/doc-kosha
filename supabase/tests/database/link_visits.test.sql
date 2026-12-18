begin;

select plan(32);

-- One owner and one workspace with a document link (alerts on), a document
-- link (alerts off) and a data-room link (alerts on). Everything rolls back.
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
  '7a000000-0000-4000-8000-000000000001',
  'authenticated',
  'authenticated',
  'link-visits-owner@example.test',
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
  '7a000000-0000-4000-8000-000000000002',
  'Link Visits Test',
  '7a000000-0000-4000-8000-000000000001'
);

insert into public.data_rooms (id, workspace_id, created_by, name)
values (
  '7a000000-0000-4000-8000-000000000003',
  '7a000000-0000-4000-8000-000000000002',
  '7a000000-0000-4000-8000-000000000001',
  'Visits Room'
);

insert into public.documents (
  id,
  workspace_id,
  created_by,
  title,
  file_type,
  storage_path,
  size_bytes,
  data_room_id
)
values
  (
    '7a000000-0000-4000-8000-000000000011',
    '7a000000-0000-4000-8000-000000000002',
    '7a000000-0000-4000-8000-000000000001',
    'Plan.pdf',
    'pdf',
    'link-visits-test/plan.pdf',
    10,
    null
  ),
  (
    '7a000000-0000-4000-8000-000000000012',
    '7a000000-0000-4000-8000-000000000002',
    '7a000000-0000-4000-8000-000000000001',
    'Room A.pdf',
    'pdf',
    'link-visits-test/room-a.pdf',
    10,
    '7a000000-0000-4000-8000-000000000003'
  ),
  (
    '7a000000-0000-4000-8000-000000000013',
    '7a000000-0000-4000-8000-000000000002',
    '7a000000-0000-4000-8000-000000000001',
    'Room B.pdf',
    'pdf',
    'link-visits-test/room-b.pdf',
    10,
    '7a000000-0000-4000-8000-000000000003'
  );

insert into public.links (
  id,
  workspace_id,
  document_id,
  data_room_id,
  created_by,
  name,
  email_notify,
  email_verification,
  collect_email_for_analytics
)
values
  (
    '7a000000-0000-4000-8000-000000000021',
    '7a000000-0000-4000-8000-000000000002',
    '7a000000-0000-4000-8000-000000000011',
    null,
    '7a000000-0000-4000-8000-000000000001',
    'Alerts on',
    true,
    false,
    false
  ),
  (
    '7a000000-0000-4000-8000-000000000022',
    '7a000000-0000-4000-8000-000000000002',
    '7a000000-0000-4000-8000-000000000011',
    null,
    '7a000000-0000-4000-8000-000000000001',
    'Alerts off, collects emails',
    false,
    true,
    true
  ),
  (
    '7a000000-0000-4000-8000-000000000023',
    '7a000000-0000-4000-8000-000000000002',
    null,
    '7a000000-0000-4000-8000-000000000003',
    '7a000000-0000-4000-8000-000000000001',
    'Room alerts',
    true,
    false,
    false
  );

-- Who may touch visits -----------------------------------------------------

select has_table('public', 'link_visits', 'the visits table exists');

select ok(
  (
    select relrowsecurity
    from pg_class
    where oid = 'public.link_visits'::regclass
  ),
  'row-level security is on for visits'
);

select is(
  (
    select count(*)::integer
    from pg_policies
    where schemaname = 'public'
      and tablename = 'link_visits'
      and roles && array['public', 'anon', 'authenticated']::name[]
  ),
  0,
  'no policy opens visits to the public key or a signed-in user'
);

select ok(
  not (
    has_table_privilege('anon', 'public.link_visits', 'select')
    or has_table_privilege('anon', 'public.link_visits', 'insert')
    or has_table_privilege('anon', 'public.link_visits', 'update')
    or has_table_privilege('anon', 'public.link_visits', 'delete')
  ),
  'anon holds no privilege on visits'
);

select ok(
  not (
    has_table_privilege('authenticated', 'public.link_visits', 'select')
    or has_table_privilege('authenticated', 'public.link_visits', 'insert')
    or has_table_privilege('authenticated', 'public.link_visits', 'update')
    or has_table_privilege('authenticated', 'public.link_visits', 'delete')
  ),
  'authenticated holds no privilege on visits'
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
  'only the server role can record a visit'
);

-- A viewer posting straight to the database with the public key.
set local role anon;

select throws_ok(
  $$select * from public.link_visits$$,
  '42501',
  null,
  'anon cannot read visits'
);

select throws_ok(
  $$
    insert into public.link_visits (
      workspace_id, link_id, resource_type, session_id, viewer_key_hash
    )
    values (
      '7a000000-0000-4000-8000-000000000002',
      '7a000000-0000-4000-8000-000000000021',
      'document',
      'forged-visit',
      repeat('a', 64)
    )
  $$,
  '42501',
  null,
  'anon cannot insert a visit'
);

select throws_ok(
  $$update public.link_visits set alert_sent_at = null$$,
  '42501',
  null,
  'anon cannot update visits'
);

select throws_ok(
  $$
    select public.record_link_visit_activity(
      p_workspace_id => '7a000000-0000-4000-8000-000000000002',
      p_link_id => '7a000000-0000-4000-8000-000000000021',
      p_resource_type => 'document',
      p_session_id => 'forged-visit',
      p_viewer_key_hash => repeat('a', 64),
      p_duration_ms => 0,
      p_at => now(),
      p_alert_due_at => now()
    )
  $$,
  '42501',
  null,
  'anon cannot call the visit recorder'
);

reset role;

-- A signed-in member of the workspace, with the public key.
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"7a000000-0000-4000-8000-000000000001","role":"authenticated"}';

select throws_ok(
  $$select * from public.link_visits$$,
  '42501',
  null,
  'a signed-in owner cannot read visits'
);

select throws_ok(
  $$
    insert into public.link_visits (
      workspace_id, link_id, resource_type, session_id, viewer_key_hash
    )
    values (
      '7a000000-0000-4000-8000-000000000002',
      '7a000000-0000-4000-8000-000000000021',
      'document',
      'forged-visit',
      repeat('a', 64)
    )
  $$,
  '42501',
  null,
  'a signed-in owner cannot insert a visit'
);

select throws_ok(
  $$update public.link_visits set alert_sent_at = null$$,
  '42501',
  null,
  'a signed-in owner cannot update visits'
);

select throws_ok(
  $$
    select public.record_link_visit_activity(
      p_workspace_id => '7a000000-0000-4000-8000-000000000002',
      p_link_id => '7a000000-0000-4000-8000-000000000021',
      p_resource_type => 'document',
      p_session_id => 'forged-visit',
      p_viewer_key_hash => repeat('a', 64),
      p_duration_ms => 0,
      p_at => now(),
      p_alert_due_at => now()
    )
  $$,
  '42501',
  null,
  'a signed-in owner cannot call the visit recorder'
);

reset role;

-- The server records a visit -----------------------------------------------

set local role service_role;

-- Three events of one session: open (12:00:00), then two dwell reports.
select lives_ok(
  $$
    select public.record_link_visit_activity(
      p_workspace_id => '7a000000-0000-4000-8000-000000000002',
      p_link_id => '7a000000-0000-4000-8000-000000000021',
      p_resource_type => 'document',
      p_session_id => 'session-one',
      p_viewer_key_hash => repeat('a', 64),
      p_duration_ms => events.duration_ms,
      p_at => events.seen_at,
      p_alert_due_at => events.seen_at + interval '2 minutes',
      p_document_id => '7a000000-0000-4000-8000-000000000011'
    )
    from (
      values
        (1, 0::bigint, '2026-12-12 12:00:00+00'::timestamptz),
        (2, 30000::bigint, '2026-12-12 12:00:40+00'::timestamptz),
        (3, 15000::bigint, '2026-12-12 12:01:10+00'::timestamptz)
    ) as events(step, duration_ms, seen_at)
    order by events.step
  $$,
  'the server role records the events of a visit'
);

select lives_ok(
  $$select count(*) from public.link_visits$$,
  'the server role can read visits'
);

select lives_ok(
  $$
    insert into public.link_visits (
      workspace_id, link_id, resource_type, session_id, viewer_key_hash
    )
    values (
      '7a000000-0000-4000-8000-000000000002',
      '7a000000-0000-4000-8000-000000000021',
      'document',
      'direct-insert',
      repeat('d', 64)
    )
  $$,
  'the server role can insert a visit'
);

select lives_ok(
  $$
    update public.link_visits
    set alert_sent_at = '2026-12-12 12:05:00+00'
    where session_id = 'direct-insert'
  $$,
  'the server role can mark a visit alerted'
);

reset role;

select is(
  (
    select count(*)::integer
    from public.link_visits
    where link_id = '7a000000-0000-4000-8000-000000000021'
      and session_id = 'session-one'
  ),
  1,
  'the events of one session make one visit'
);

select ok(
  (
    select
      started_at = '2026-12-12 12:00:00+00'
      and last_seen_at = '2026-12-12 12:01:10+00'
      and reading_ms = 45000
      and files_opened = array['7a000000-0000-4000-8000-000000000011']::uuid[]
      and resource_type = 'document'
      and viewer_email is null
      and alert_sent_at is null
    from public.link_visits
    where link_id = '7a000000-0000-4000-8000-000000000021'
      and session_id = 'session-one'
  ),
  'later events move last_seen_at, add reading time and list each file once'
);

select is(
  (
    select count(*)::integer
    from public.lifecycle_email_jobs
    where email_key = 'view-alert'
      and dedupe_key like 'view-alert:7a000000-0000-4000-8000-000000000021:%'
  ),
  1,
  'one visit queues one view alert'
);

select ok(
  (
    select
      j.workspace_id = '7a000000-0000-4000-8000-000000000002'
      and j.user_id is null
      and j.status = 'queued'
      and j.scheduled_for = '2026-12-12 12:02:00+00'
      and j.payload ->> 'visitId' = v.id::text
      and j.queue_message_id is not null
    from public.lifecycle_email_jobs j
    join public.link_visits v
      on v.link_id = '7a000000-0000-4000-8000-000000000021'
     and v.session_id = 'session-one'
    where j.dedupe_key =
      'view-alert:7a000000-0000-4000-8000-000000000021:session-one'
  ),
  'the alert is due a quiet period after the first event and names the visit'
);

-- The viewer's email is kept only when the link collects it.
select public.record_link_visit_activity(
  p_workspace_id => '7a000000-0000-4000-8000-000000000002',
  p_link_id => '7a000000-0000-4000-8000-000000000021',
  p_resource_type => 'document',
  p_session_id => 'email-not-collected',
  p_viewer_key_hash => repeat('e', 64),
  p_duration_ms => 0,
  p_at => now(),
  p_alert_due_at => now() + interval '2 minutes',
  p_viewer_email => 'someone@example.test',
  p_document_id => '7a000000-0000-4000-8000-000000000011'
);

select ok(
  (
    select viewer_email is null
    from public.link_visits
    where link_id = '7a000000-0000-4000-8000-000000000021'
      and session_id = 'email-not-collected'
  ),
  'a link that does not collect emails never stores the viewer''s email'
);

-- Alerts off: the visit is kept, nothing is queued.
select public.record_link_visit_activity(
  p_workspace_id => '7a000000-0000-4000-8000-000000000002',
  p_link_id => '7a000000-0000-4000-8000-000000000022',
  p_resource_type => 'document',
  p_session_id => 'session-two',
  p_viewer_key_hash => repeat('b', 64),
  p_duration_ms => 0,
  p_at => now(),
  p_alert_due_at => now() + interval '2 minutes',
  p_viewer_email => 'viewer@example.test',
  p_document_id => '7a000000-0000-4000-8000-000000000011'
);

select ok(
  exists (
    select 1
    from public.link_visits
    where link_id = '7a000000-0000-4000-8000-000000000022'
      and viewer_email = 'viewer@example.test'
  )
  and not exists (
    select 1
    from public.lifecycle_email_jobs
    where dedupe_key like 'view-alert:7a000000-0000-4000-8000-000000000022:%'
  ),
  'with alerts off the visit is kept but no alert is queued'
);

-- A room visit: the room page (no file), then files A, B and A again.
select public.record_link_visit_activity(
  p_workspace_id => '7a000000-0000-4000-8000-000000000002',
  p_link_id => '7a000000-0000-4000-8000-000000000023',
  p_resource_type => 'data_room',
  p_session_id => 'room-session',
  p_viewer_key_hash => repeat('c', 64),
  p_duration_ms => events.duration_ms,
  p_at => now(),
  p_alert_due_at => now() + interval '2 minutes',
  p_document_id => events.file_id
)
from (
  values
    (1, null::uuid, 0::bigint),
    (2, '7a000000-0000-4000-8000-000000000012'::uuid, 0::bigint),
    (3, '7a000000-0000-4000-8000-000000000013'::uuid, 20000::bigint),
    (4, '7a000000-0000-4000-8000-000000000012'::uuid, 10000::bigint)
) as events(step, file_id, duration_ms)
order by events.step;

select ok(
  (
    select
      files_opened = array[
        '7a000000-0000-4000-8000-000000000012',
        '7a000000-0000-4000-8000-000000000013'
      ]::uuid[]
      and reading_ms = 30000
      and resource_type = 'data_room'
    from public.link_visits
    where link_id = '7a000000-0000-4000-8000-000000000023'
      and session_id = 'room-session'
  ),
  'a room visit lists each file opened once, in the order opened'
);

select public.record_link_visit_activity(
  p_workspace_id => '7a000000-0000-4000-8000-000000000002',
  p_link_id => '7a000000-0000-4000-8000-000000000023',
  p_resource_type => 'data_room',
  p_session_id => 'room-session',
  p_viewer_key_hash => repeat('c', 64),
  p_duration_ms => 0,
  p_at => now(),
  p_alert_due_at => now(),
  p_document_id => gen_random_uuid()
)
from generate_series(1, 60);

select is(
  (
    select cardinality(files_opened)
    from public.link_visits
    where link_id = '7a000000-0000-4000-8000-000000000023'
      and session_id = 'room-session'
  ),
  50,
  'a visit lists at most 50 files'
);

select is(
  (
    select count(*)::integer
    from public.lifecycle_email_jobs
    where dedupe_key =
      'view-alert:7a000000-0000-4000-8000-000000000023:room-session'
  ),
  1,
  'a room visit queues one alert, not one per file'
);

-- Guards --------------------------------------------------------------------

select throws_ok(
  $$
    select public.record_link_visit_activity(
      p_workspace_id => gen_random_uuid(),
      p_link_id => '7a000000-0000-4000-8000-000000000021',
      p_resource_type => 'document',
      p_session_id => 'other-workspace',
      p_viewer_key_hash => repeat('a', 64),
      p_duration_ms => 0,
      p_at => now(),
      p_alert_due_at => now()
    )
  $$,
  'P0001',
  null,
  'a visit cannot be filed under another workspace'
);

select throws_ok(
  $$
    select public.record_link_visit_activity(
      p_workspace_id => '7a000000-0000-4000-8000-000000000002',
      p_link_id => '7a000000-0000-4000-8000-000000000021',
      p_resource_type => 'document',
      p_session_id => 'address-as-key',
      p_viewer_key_hash => '203.0.113.7',
      p_duration_ms => 0,
      p_at => now(),
      p_alert_due_at => now()
    )
  $$,
  '23514',
  null,
  'the viewer key is stored only as a hash, never as an address'
);

select throws_ok(
  $$
    select public.record_link_visit_activity(
      p_workspace_id => '7a000000-0000-4000-8000-000000000002',
      p_link_id => '7a000000-0000-4000-8000-000000000021',
      p_resource_type => 'data_room',
      p_session_id => 'wrong-type',
      p_viewer_key_hash => repeat('a', 64),
      p_duration_ms => 0,
      p_at => now(),
      p_alert_due_at => now()
    )
  $$,
  '22023',
  null,
  'a visit takes its type from its link'
);

set local role service_role;

select throws_ok(
  $$
    insert into public.link_visits (
      workspace_id, link_id, resource_type, session_id, viewer_key_hash
    )
    values (
      '7a000000-0000-4000-8000-000000000002',
      '7a000000-0000-4000-8000-000000000021',
      'folder',
      'folder-visit',
      repeat('a', 64)
    )
  $$,
  '23514',
  null,
  'visits are for document and data-room links only'
);

reset role;

select throws_ok(
  $$
    select public.record_link_visit_activity(
      p_workspace_id => '7a000000-0000-4000-8000-000000000002',
      p_link_id => '7a000000-0000-4000-8000-000000000021',
      p_resource_type => 'document',
      p_session_id => '',
      p_viewer_key_hash => repeat('a', 64),
      p_duration_ms => 0,
      p_at => now(),
      p_alert_due_at => now()
    )
  $$,
  '23514',
  null,
  'a visit needs a session id'
);

select * from finish();

rollback;
