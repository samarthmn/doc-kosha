begin;

select plan(24);

-- Pre-AI (DK-82), items 2 and 5. workspace_has_feature gives the paid-only
-- features (REST, MCP, AI) to an active, in-period Essential, Plus or Max
-- subscription and to nothing else (D1, D2, D8), while a trial keeps audit
-- export. The explicit-caller folder functions create a nested tree, record
-- the key actor, and refuse a move into the folder itself, into a child or
-- into another workspace, leaving the folder as it was. Everything rolls
-- back.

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
    ('6a000000-0000-4000-8000-000000000001'::uuid, 'preai-owner@example.test'),
    ('6a000000-0000-4000-8000-000000000002'::uuid, 'preai-viewer@example.test'),
    ('6a000000-0000-4000-8000-000000000003'::uuid, 'preai-other@example.test')
) as u(id, email);

insert into public.workspaces (id, name, created_by)
values
  ('6a000000-0000-4000-8000-0000000000a1', 'PreAI Essential', '6a000000-0000-4000-8000-000000000001'),
  ('6a000000-0000-4000-8000-0000000000a2', 'PreAI Plus', '6a000000-0000-4000-8000-000000000001'),
  ('6a000000-0000-4000-8000-0000000000a3', 'PreAI Max', '6a000000-0000-4000-8000-000000000001'),
  ('6a000000-0000-4000-8000-0000000000a4', 'PreAI Trial', '6a000000-0000-4000-8000-000000000001'),
  ('6a000000-0000-4000-8000-0000000000a5', 'PreAI Past due', '6a000000-0000-4000-8000-000000000001'),
  ('6a000000-0000-4000-8000-0000000000a6', 'PreAI Lapsed', '6a000000-0000-4000-8000-000000000001'),
  ('6a000000-0000-4000-8000-0000000000a7', 'PreAI Free', '6a000000-0000-4000-8000-000000000001'),
  ('6a000000-0000-4000-8000-0000000000a8', 'PreAI Other', '6a000000-0000-4000-8000-000000000003');

delete from public.workspace_subscriptions
where workspace_id::text like '6a000000-0000-4000-8000-0000000000a%';

insert into public.workspace_subscriptions (
  workspace_id, plan_id, billing_interval, status, trial_started_at,
  trial_ends_at, current_period_ends_at
)
values
  ('6a000000-0000-4000-8000-0000000000a1', 'essential', 'month', 'active', null, null, now() + interval '20 days'),
  ('6a000000-0000-4000-8000-0000000000a2', 'plus', 'year', 'active', null, null, now() + interval '200 days'),
  ('6a000000-0000-4000-8000-0000000000a3', 'max', 'month', 'active', null, null, now() + interval '20 days'),
  ('6a000000-0000-4000-8000-0000000000a4', 'essential', 'month', 'trialing', now() - interval '1 day', now() + interval '13 days', null),
  ('6a000000-0000-4000-8000-0000000000a5', 'essential', 'month', 'past_due', null, null, now() + interval '5 days'),
  ('6a000000-0000-4000-8000-0000000000a6', 'essential', 'month', 'active', null, null, now() - interval '1 minute'),
  ('6a000000-0000-4000-8000-0000000000a7', 'free', 'month', 'active', null, null, null),
  ('6a000000-0000-4000-8000-0000000000a8', 'essential', 'month', 'active', null, null, now() + interval '20 days');

insert into public.workspace_members (workspace_id, user_id, documents_access, data_rooms_access_all)
values ('6a000000-0000-4000-8000-0000000000a1', '6a000000-0000-4000-8000-000000000002', 'viewer', 'viewer');

-- 1-12: the paid-only features.
select ok(public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a1', 'rest_api'), 'active Essential has rest_api');
select ok(public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a2', 'rest_api'), 'active Plus has rest_api');
select ok(public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a3', 'rest_api'), 'active Max has rest_api');
select ok(public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a3', 'ai_processing'), 'active Max has ai_processing');
select ok(public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a2', 'mcp_access'), 'active Plus has mcp_access');
select ok(not public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a4', 'rest_api'), 'a trial has no rest_api (D2)');
select ok(not public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a4', 'ai_processing'), 'a trial has no ai_processing (D2)');
select ok(not public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a5', 'rest_api'), 'past due has no rest_api (D8)');
select ok(not public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a6', 'rest_api'), 'a lapsed period has no rest_api (D8)');
select ok(not public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a7', 'rest_api'), 'Free has no rest_api (D1)');
select ok(public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a4', 'audit_export'), 'a trial keeps audit_export (D2)');
select ok(not public.workspace_has_feature('6a000000-0000-4000-8000-0000000000a1', 'no_such_feature'), 'an unknown feature fails closed');

-- 13-24: folders through the explicit-caller functions, as an API key.
create temporary table t_ids (name text primary key, id uuid) on commit drop;

insert into t_ids
select 'top', (public.create_folder_for_caller(
  '6a000000-0000-4000-8000-000000000001', '{"type":"key","ref":"key:preai-test"}',
  '6a000000-0000-4000-8000-0000000000a1', null, null, 'Top') -> 'folder' ->> 'id')::uuid;
insert into t_ids
select 'middle', (public.create_folder_for_caller(
  '6a000000-0000-4000-8000-000000000001', '{"type":"key","ref":"key:preai-test"}',
  '6a000000-0000-4000-8000-0000000000a1', null, (select id from t_ids where name = 'top'), 'Middle') -> 'folder' ->> 'id')::uuid;
insert into t_ids
select 'bottom', (public.create_folder_for_caller(
  '6a000000-0000-4000-8000-000000000001', '{"type":"key","ref":"key:preai-test"}',
  '6a000000-0000-4000-8000-0000000000a1', null, (select id from t_ids where name = 'middle'), 'Bottom') -> 'folder' ->> 'id')::uuid;
insert into t_ids
select 'foreign', (public.create_folder_for_caller(
  '6a000000-0000-4000-8000-000000000003', '{"type":"member","userId":"6a000000-0000-4000-8000-000000000003"}',
  '6a000000-0000-4000-8000-0000000000a8', null, null, 'Foreign') -> 'folder' ->> 'id')::uuid;

select is((select count(*)::int from t_ids where id is not null), 4, 'a three-level tree and a folder in another workspace are created');
select is(
  (select parent_folder_id from public.folders where id = (select id from t_ids where name = 'bottom')),
  (select id from t_ids where name = 'middle'),
  'the bottom folder sits under the middle one'
);
select is(
  (select created_by from public.folders where id = (select id from t_ids where name = 'top')),
  '6a000000-0000-4000-8000-000000000001'::uuid,
  'created_by is the key''s user'
);
select ok(
  exists (
    select 1 from public.audit_events
    where workspace_id = '6a000000-0000-4000-8000-0000000000a1'
      and actor_ref = 'key:preai-test'
  ),
  'the audit rows name the key actor'
);

create temporary table t_before on commit drop as
select id, parent_folder_id, name, workspace_id from public.folders
where id = (select id from t_ids where name = 'top');

select is(
  public.move_folder_for_caller(
    '6a000000-0000-4000-8000-000000000001', '{"type":"key","ref":"key:preai-test"}',
    '6a000000-0000-4000-8000-0000000000a1', (select id from t_ids where name = 'top'),
    (select id from t_ids where name = 'top')) ->> 'ok',
  'false', 'a move into the folder itself is refused');
select is(
  public.move_folder_for_caller(
    '6a000000-0000-4000-8000-000000000001', '{"type":"key","ref":"key:preai-test"}',
    '6a000000-0000-4000-8000-0000000000a1', (select id from t_ids where name = 'top'),
    (select id from t_ids where name = 'bottom')) ->> 'ok',
  'false', 'a move into its own grandchild is refused');
select is(
  public.move_folder_for_caller(
    '6a000000-0000-4000-8000-000000000001', '{"type":"key","ref":"key:preai-test"}',
    '6a000000-0000-4000-8000-0000000000a1', (select id from t_ids where name = 'top'),
    (select id from t_ids where name = 'foreign')) ->> 'ok',
  'false', 'a move into another workspace''s folder is refused');
select is(
  public.move_folder_for_caller(
    '6a000000-0000-4000-8000-000000000001', '{"type":"key","ref":"key:preai-test"}',
    '6a000000-0000-4000-8000-0000000000a8', (select id from t_ids where name = 'foreign'), null) ->> 'ok',
  'false', 'a caller cannot move another workspace''s folder');
select results_eq(
  $$ select id, parent_folder_id, name, workspace_id from public.folders where id = (select id from t_ids where name = 'top') $$,
  $$ select id, parent_folder_id, name, workspace_id from t_before $$,
  'the refused moves left the folder unchanged'
);
select is(
  public.create_folder_for_caller(
    '6a000000-0000-4000-8000-000000000002', '{"type":"member","userId":"6a000000-0000-4000-8000-000000000002"}',
    '6a000000-0000-4000-8000-0000000000a1', null, null, 'Viewer folder') ->> 'ok',
  'false', 'a viewer member cannot create a folder');
select is(
  public.create_folder_for_caller(
    '6a000000-0000-4000-8000-000000000001', '{"type":"member","userId":"6a000000-0000-4000-8000-000000000002"}',
    '6a000000-0000-4000-8000-0000000000a1', null, null, 'Spoofed actor') ->> 'ok',
  'false', 'an actor that is not the caller is refused');
select is(
  public.move_folder_for_caller(
    '6a000000-0000-4000-8000-000000000001', '{"type":"key","ref":"key:preai-test"}',
    '6a000000-0000-4000-8000-0000000000a1', (select id from t_ids where name = 'bottom'), null) ->> 'ok',
  'true', 'a valid move to the top level works');

select * from finish();
rollback;
