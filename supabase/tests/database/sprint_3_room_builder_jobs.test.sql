begin;

select plan(31);

-- Sprint 3, tasks 10 and 11. create_data_room_with_tree makes one room and
-- its nested folders in one transaction for an allowed member, replays a
-- repeated request key, and leaves nothing behind when it refuses. The job
-- table hands out leases: a stale worker cannot write, retries are bounded,
-- and only the service role reaches either. Everything rolls back.

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, email_change, email_change_token_new, recovery_token
)
select
  '00000000-0000-0000-0000-000000000000', u.id, 'authenticated',
  'authenticated', u.email, '', now(),
  '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(),
  now(), '', '', '', ''
from (
  values
    ('5b000000-0000-4000-8000-000000000001'::uuid, 's3-builder-owner@example.test'),
    ('5b000000-0000-4000-8000-000000000002'::uuid, 's3-builder-viewer@example.test'),
    ('5b000000-0000-4000-8000-000000000003'::uuid, 's3-builder-outsider@example.test')
) as u(id, email);

insert into public.workspaces (id, name, created_by)
values
  ('5b000000-0000-4000-8000-0000000000a1', 'S3 Builder', '5b000000-0000-4000-8000-000000000001'),
  ('5b000000-0000-4000-8000-0000000000a2', 'S3 Builder Other', '5b000000-0000-4000-8000-000000000003');

delete from public.workspace_subscriptions
where workspace_id in ('5b000000-0000-4000-8000-0000000000a1', '5b000000-0000-4000-8000-0000000000a2');
insert into public.workspace_subscriptions (workspace_id, plan_id, billing_interval, status, trial_started_at, trial_ends_at)
values
  ('5b000000-0000-4000-8000-0000000000a1', 'essential', 'month', 'trialing', now() - interval '1 day', now() + interval '13 days'),
  ('5b000000-0000-4000-8000-0000000000a2', 'essential', 'month', 'trialing', now() - interval '1 day', now() + interval '13 days');

insert into public.workspace_members (workspace_id, user_id, documents_access, data_rooms_access_all)
values ('5b000000-0000-4000-8000-0000000000a1', '5b000000-0000-4000-8000-000000000002', 'editor', 'viewer');

create temporary table rooms_before on commit drop as
select count(*)::int as n from public.data_rooms where workspace_id = '5b000000-0000-4000-8000-0000000000a1';

-- Task 11: an allowed creator gets one room with the requested nesting -------

create temporary table built on commit drop as
select public.create_data_room_with_tree(
  '5b000000-0000-4000-8000-0000000000a1',
  '{"type":"member","userId":"5b000000-0000-4000-8000-000000000001"}'::jsonb,
  'req-tree-1',
  'Tree room',
  null,
  '[{"key":"a","parentKey":null,"name":"A"},
    {"key":"b","parentKey":"a","name":"B"},
    {"key":"c","parentKey":"b","name":"C"},
    {"key":"a2","parentKey":null,"name":"A2"}]'::jsonb
) as r;

select is((select r->>'ok' from built), 'true', 'the owner creates a room with a tree');
select is((select (r->>'replayed')::boolean from built), false, 'the first call is not a replay');
select is(
  (select count(*)::int from public.folders f where f.data_room_id = (select (r->'room'->>'id')::uuid from built)),
  4,
  'every requested folder exists in the room'
);
select is(
  (
    select c.parent_folder_id = b.id and b.parent_folder_id = a.id and a.parent_folder_id is null
    from public.folders a, public.folders b, public.folders c
    where a.data_room_id = (select (r->'room'->>'id')::uuid from built)
      and a.name = 'A' and b.name = 'B' and c.name = 'C'
      and b.data_room_id = a.data_room_id and c.data_room_id = a.data_room_id
  ),
  true,
  'C sits in B, which sits in A, at the top of the room'
);
select is(
  (select created_by from public.data_rooms where id = (select (r->'room'->>'id')::uuid from built)),
  '5b000000-0000-4000-8000-000000000001'::uuid,
  'the room records the explicit actor as its creator'
);
select is(
  (
    select count(*)::int from public.audit_events e
    where e.data_room_id = (select (r->'room'->>'id')::uuid from built)
      and e.resource_type = 'data_rooms' and e.event_type = 'insert'
  ),
  1,
  'one creation entry for the room'
);
select is(
  (
    select e.actor_type || ':' || e.actor_user_id::text from public.audit_events e
    where e.data_room_id = (select (r->'room'->>'id')::uuid from built)
      and e.resource_type = 'data_rooms' and e.event_type = 'insert'
  ),
  'member:5b000000-0000-4000-8000-000000000001',
  'the creation entry names the member who asked, with no session'
);

-- A retry of the finished request returns the first room and makes no other.
select is(
  (
    select (x->>'replayed')::boolean and x->'room'->>'id' = (select r->'room'->>'id' from built)
    from public.create_data_room_with_tree(
      '5b000000-0000-4000-8000-0000000000a1',
      '{"type":"member","userId":"5b000000-0000-4000-8000-000000000001"}'::jsonb,
      'req-tree-1', 'Tree room', null,
      '[{"key":"a","parentKey":null,"name":"A"},
        {"key":"b","parentKey":"a","name":"B"},
        {"key":"c","parentKey":"b","name":"C"},
        {"key":"a2","parentKey":null,"name":"A2"}]'::jsonb
    ) as x
  ),
  true,
  'a repeated request key returns the first room'
);
select is(
  (select public.create_data_room_with_tree(
     '5b000000-0000-4000-8000-0000000000a1',
     '{"type":"member","userId":"5b000000-0000-4000-8000-000000000001"}'::jsonb,
     'req-tree-1', 'Another name', null, '[]'::jsonb)->>'code'),
  'REQUEST_KEY_REUSED',
  'the same key with a different request is refused'
);
select is(
  (select count(*)::int from public.data_rooms where workspace_id = '5b000000-0000-4000-8000-0000000000a1') - (select n from rooms_before),
  1,
  'after three calls the workspace has exactly one new room'
);

-- Refusals leave no room and no folder.
create temporary table refusals on commit drop as
select k.label, public.create_data_room_with_tree(
  k.ws, k.actor, k.request_key, 'Refused room', null, k.folders
)->>'code' as code
from (
  values
    ('unknown parent', '5b000000-0000-4000-8000-0000000000a1'::uuid,
     '{"type":"member","userId":"5b000000-0000-4000-8000-000000000001"}'::jsonb, 'req-bad-1',
     '[{"key":"a","parentKey":null,"name":"A"},{"key":"b","parentKey":"zz","name":"B"}]'::jsonb),
    ('cycle', '5b000000-0000-4000-8000-0000000000a1'::uuid,
     '{"type":"member","userId":"5b000000-0000-4000-8000-000000000001"}'::jsonb, 'req-bad-2',
     '[{"key":"a","parentKey":"b","name":"A"},{"key":"b","parentKey":"a","name":"B"}]'::jsonb),
    ('too deep', '5b000000-0000-4000-8000-0000000000a1'::uuid,
     '{"type":"member","userId":"5b000000-0000-4000-8000-000000000001"}'::jsonb, 'req-bad-3',
     (select jsonb_agg(jsonb_build_object('key', 'k' || g, 'parentKey', case when g = 1 then null else 'k' || (g - 1) end, 'name', 'L' || g) order by g)
      from generate_series(1, 11) g)),
    ('duplicate sibling name', '5b000000-0000-4000-8000-0000000000a1'::uuid,
     '{"type":"member","userId":"5b000000-0000-4000-8000-000000000001"}'::jsonb, 'req-bad-4',
     '[{"key":"a","parentKey":null,"name":"Same"},{"key":"b","parentKey":null,"name":"same"}]'::jsonb),
    ('viewer member', '5b000000-0000-4000-8000-0000000000a1'::uuid,
     '{"type":"member","userId":"5b000000-0000-4000-8000-000000000002"}'::jsonb, 'req-bad-5', '[]'::jsonb),
    ('outsider', '5b000000-0000-4000-8000-0000000000a1'::uuid,
     '{"type":"member","userId":"5b000000-0000-4000-8000-000000000003"}'::jsonb, 'req-bad-6', '[]'::jsonb),
    ('system actor', '5b000000-0000-4000-8000-0000000000a1'::uuid,
     '{"type":"system","ref":"cron"}'::jsonb, 'req-bad-7', '[]'::jsonb)
) as k(label, ws, actor, request_key, folders);

select is((select code from refusals where label = 'unknown parent'), 'UNKNOWN_PARENT', 'a parent outside the request is refused');
select is((select code from refusals where label = 'cycle'), 'TREE_CYCLE', 'a cycle is refused');
select is((select code from refusals where label = 'too deep'), 'TOO_DEEP', 'eleven levels are refused');
select is((select code from refusals where label = 'duplicate sibling name'), 'DUPLICATE_NAME', 'two siblings with one name are refused');
select is((select code from refusals where label = 'viewer member'), 'FORBIDDEN', 'a member without room editing is refused');
select is((select code from refusals where label = 'outsider'), 'FORBIDDEN', 'a user from another workspace is refused');
select is((select code from refusals where label = 'system actor'), 'INVALID_ACTOR', 'a non-member actor is refused');
select is(
  (select count(*)::int from public.data_rooms where workspace_id = '5b000000-0000-4000-8000-0000000000a1' and name = 'Refused room'),
  0,
  'no refused request left a room'
);
select is(
  (select count(*)::int from public.data_room_create_requests where request_key like 'req-bad-%'),
  0,
  'no refused request left a request key'
);

set local role authenticated;
set local request.jwt.claims = '{"sub":"5b000000-0000-4000-8000-000000000001","role":"authenticated"}';
select throws_ok(
  $$ select public.create_data_room_with_tree(
       '5b000000-0000-4000-8000-0000000000a1',
       '{"type":"member","userId":"5b000000-0000-4000-8000-000000000001"}'::jsonb,
       'req-direct', 'Direct', null, '[]'::jsonb) $$,
  '42501', null,
  'a signed-in user cannot call the room builder directly'
);
reset role;

-- Task 10: leases, bounded retries and the dead list -------------------------

create temporary table job on commit drop as
select (public.enqueue_background_job(
  'document.convert', '5b000000-0000-4000-8000-0000000000a1',
  '{"documentId":"x"}'::jsonb, '{"type":"system","ref":"test"}'::jsonb,
  's3-job-1', 2, null, false
)->>'id')::uuid as id;

select is(
  (public.enqueue_background_job(
    'document.convert', '5b000000-0000-4000-8000-0000000000a1',
    '{"documentId":"x"}'::jsonb, '{"type":"system","ref":"test"}'::jsonb,
    's3-job-1', 2, null, false
  )->>'created')::boolean,
  false,
  'a replayed enqueue makes no second job'
);

create temporary table claim1 on commit drop as
select public.claim_background_job(60000, (select id from job)) as c;
select is((select c->>'status' from claim1), 'running', 'a claim runs the job under a lease');

-- The first worker stalls past its lease; a second worker takes the job.
select public.set_background_job_clock(now() + interval '2 minutes');
create temporary table claim2 on commit drop as
select public.claim_background_job(60000, (select id from job)) as c;
select isnt((select c->>'lease_token' from claim2), (select c->>'lease_token' from claim1), 'an expired lease is claimed again with a new token');
select is(
  public.save_background_job_progress((select id from job), (select (c->>'lease_token')::uuid from claim1), '{"step":9}'::jsonb),
  false,
  'the stale worker cannot save progress'
);
select is(
  public.finish_background_job((select id from job), (select (c->>'lease_token')::uuid from claim1), null),
  false,
  'the stale worker cannot finish the job'
);
select is(
  (select attempts from public.background_jobs where id = (select id from job)),
  2,
  'two claims are two attempts'
);
-- The second attempt fails transiently: with max_attempts 2 the job is dead.
select is(
  public.retry_background_job((select id from job), (select (c->>'lease_token')::uuid from claim2), 'engine_unavailable', 1000, 60000),
  'dead',
  'retries stop at max_attempts and the job goes dead'
);
select is(
  public.claim_background_job(60000, (select id from job)),
  null,
  'a dead job is never claimed again'
);
select is(
  (select d->>'last_error_code' from jsonb_array_elements(public.list_dead_background_jobs(100, 'document.convert')) d
   where d->>'id' = (select id::text from job)),
  'engine_unavailable',
  'the dead list shows the job and its error code'
);
select is(
  (select bool_and(not (d ? 'payload') and not (d ? 'actor') and not (d ? 'lease_token'))
   from jsonb_array_elements(public.list_dead_background_jobs(100, null)) d),
  true,
  'the dead list carries no payload, actor or lease token'
);

set local role authenticated;
set local request.jwt.claims = '{"sub":"5b000000-0000-4000-8000-000000000001","role":"authenticated"}';
select throws_ok(
  $$ select count(*) from public.background_jobs $$,
  '42501', null,
  'a signed-in user cannot read the job table'
);
reset role;

select * from finish();
rollback;
