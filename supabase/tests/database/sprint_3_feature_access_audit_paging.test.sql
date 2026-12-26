begin;

select plan(28);

-- Sprint 3, tasks 4 and 6. workspace_has_feature gives audit_export to
-- Essential, Plus, Max and an active Essential trial only, and fails closed.
-- list_audit_events pages an owner's log by (created_at desc, id desc) with
-- no gap or duplicate on tied timestamps, combines its filters, and gives
-- other users nothing. Everything rolls back.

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
    ('5a000000-0000-4000-8000-000000000001'::uuid, 's3-owner@example.test'),
    ('5a000000-0000-4000-8000-000000000002'::uuid, 's3-member@example.test'),
    ('5a000000-0000-4000-8000-000000000003'::uuid, 's3-other@example.test')
) as u(id, email);

-- One workspace per plan case, all owned by the first user, and one more
-- owned by the third user.
insert into public.workspaces (id, name, created_by)
values
  ('5a000000-0000-4000-8000-0000000000a1', 'S3 Free', '5a000000-0000-4000-8000-000000000001'),
  ('5a000000-0000-4000-8000-0000000000a2', 'S3 Essential', '5a000000-0000-4000-8000-000000000001'),
  ('5a000000-0000-4000-8000-0000000000a3', 'S3 Plus', '5a000000-0000-4000-8000-000000000001'),
  ('5a000000-0000-4000-8000-0000000000a4', 'S3 Max', '5a000000-0000-4000-8000-000000000001'),
  ('5a000000-0000-4000-8000-0000000000a5', 'S3 Trial', '5a000000-0000-4000-8000-000000000001'),
  ('5a000000-0000-4000-8000-0000000000a6', 'S3 Trial expired', '5a000000-0000-4000-8000-000000000001'),
  ('5a000000-0000-4000-8000-0000000000a7', 'S3 No subscription', '5a000000-0000-4000-8000-000000000001'),
  ('5a000000-0000-4000-8000-0000000000a8', 'S3 Essential lapsed', '5a000000-0000-4000-8000-000000000001'),
  ('5a000000-0000-4000-8000-0000000000a9', 'S3 Other owner', '5a000000-0000-4000-8000-000000000003');

-- Workspace creation may add a default subscription row; start clean.
delete from public.workspace_subscriptions
where workspace_id::text like '5a000000-0000-4000-8000-0000000000a%';

insert into public.workspace_subscriptions (
  workspace_id, plan_id, billing_interval, status, trial_started_at,
  trial_ends_at, current_period_ends_at
)
values
  ('5a000000-0000-4000-8000-0000000000a1', 'free', 'month', 'active', null, null, null),
  ('5a000000-0000-4000-8000-0000000000a2', 'essential', 'month', 'active', null, null, now() + interval '20 days'),
  ('5a000000-0000-4000-8000-0000000000a3', 'plus', 'year', 'active', null, null, now() + interval '200 days'),
  ('5a000000-0000-4000-8000-0000000000a4', 'max', 'month', 'active', null, null, null),
  ('5a000000-0000-4000-8000-0000000000a5', 'essential', 'month', 'trialing', now() - interval '1 day', now() + interval '13 days', null),
  ('5a000000-0000-4000-8000-0000000000a6', 'essential', 'month', 'trialing', now() - interval '15 days', now() - interval '1 second', null),
  ('5a000000-0000-4000-8000-0000000000a8', 'essential', 'month', 'active', null, null, now() - interval '8 days'),
  ('5a000000-0000-4000-8000-0000000000a9', 'plus', 'month', 'active', null, null, null);

-- The second user is an editor member of the Essential workspace.
insert into public.workspace_members (workspace_id, user_id, documents_access, data_rooms_access_all)
values ('5a000000-0000-4000-8000-0000000000a2', '5a000000-0000-4000-8000-000000000002', 'editor', 'editor');

-- Task 4: the SQL answer per plan ----------------------------------------------

select is(public.workspace_has_feature('5a000000-0000-4000-8000-0000000000a1', 'audit_export'), false, 'Free has no audit export');
select is(public.workspace_has_feature('5a000000-0000-4000-8000-0000000000a2', 'audit_export'), true, 'Essential has audit export');
select is(public.workspace_has_feature('5a000000-0000-4000-8000-0000000000a3', 'audit_export'), true, 'Plus has audit export');
select is(public.workspace_has_feature('5a000000-0000-4000-8000-0000000000a4', 'audit_export'), true, 'Max has audit export');
select is(public.workspace_has_feature('5a000000-0000-4000-8000-0000000000a5', 'audit_export'), true, 'an active Essential trial has audit export');
select is(public.workspace_has_feature('5a000000-0000-4000-8000-0000000000a6', 'audit_export'), false, 'an expired Essential trial has no audit export');
select is(public.workspace_has_feature('5a000000-0000-4000-8000-0000000000a7', 'audit_export'), false, 'a workspace with no subscription row has no audit export');
select is(public.workspace_has_feature('5a000000-0000-4000-8000-0000000000a8', 'audit_export'), false, 'an Essential subscription more than 7 days past its period has no audit export');
select is(public.workspace_has_feature('5a000000-0000-4000-8000-0000000000a2', 'no_such_feature'), false, 'an unknown feature gives no access');
select is(public.workspace_has_feature('5a000000-0000-4000-8000-0000000000a2', null), false, 'a null feature gives no access');
select is(public.workspace_has_feature(null, 'audit_export'), false, 'a null workspace gives no access');
select is(public.workspace_has_feature('5a000000-0000-4000-8000-0000000000ff', 'audit_export'), false, 'a workspace that does not exist gives no access');

-- Only the service role may ask; a signed-in user cannot probe other workspaces.
set local role authenticated;
set local request.jwt.claims = '{"sub":"5a000000-0000-4000-8000-000000000003","role":"authenticated"}';
select throws_ok(
  $$ select public.workspace_has_feature('5a000000-0000-4000-8000-0000000000a2', 'audit_export') $$,
  '42501',
  null,
  'a signed-in user cannot call workspace_has_feature'
);
select throws_ok(
  $$ insert into public.plan_features (plan_id, feature) values ('free', 'audit_export') $$,
  '42501',
  null,
  'a signed-in user cannot give Free a paid feature'
);
reset role;

-- Task 6: paging ---------------------------------------------------------------

insert into public.documents (id, workspace_id, created_by, title, file_type, storage_path, size_bytes)
values (
  '5a000000-0000-4000-8000-0000000000d1',
  '5a000000-0000-4000-8000-0000000000a2',
  '5a000000-0000-4000-8000-000000000001',
  'Paging.pdf', 'pdf', 's3-paging/paging.pdf', 10
);

-- 250 listed link entries in 50 timestamps, five entries per timestamp
-- (ties), on top of the trigger's own entry for the document insert.
-- Even rows are inserts, odd rows updates, every fifth row by the member.
insert into public.audit_events (
  id, workspace_id, actor_user_id, actor_type, event_type, resource_type,
  resource_id, document_id, metadata, created_at
)
select
  ('5a000000-0000-4000-8000-' || lpad(to_hex(1000 + g), 12, '0'))::uuid,
  '5a000000-0000-4000-8000-0000000000a2',
  case when g % 5 = 0 then '5a000000-0000-4000-8000-000000000002'::uuid
       else '5a000000-0000-4000-8000-000000000001'::uuid end,
  'member',
  case when g % 2 = 0 then 'insert' else 'update' end,
  'links',
  gen_random_uuid(),
  '5a000000-0000-4000-8000-0000000000d1',
  jsonb_build_object('table', 'links', 'operation', case when g % 2 = 0 then 'INSERT' else 'UPDATE' end,
    'new', jsonb_build_object('name', 'Link ' || g)),
  timestamptz '2026-01-01 00:00:00+00' + ((g / 5) * interval '1 minute')
from generate_series(0, 249) as g;

-- Walks every page with the returned cursor, as the screen and export do.
create function pg_temp.walk_audit(
  p_actions text[] default null,
  p_from timestamptz default null,
  p_to timestamptz default null,
  p_actor_type text default null,
  p_actor_user_id uuid default null,
  p_limit integer default 50
) returns setof uuid
language plpgsql
as $$
declare
  v_cursor_at timestamptz := null;
  v_cursor_id uuid := null;
  v_count integer;
  r record;
begin
  loop
    v_count := 0;
    for r in
      select e.id, e.created_at
      from public.list_audit_events(
        p_workspace_id => '5a000000-0000-4000-8000-0000000000a2',
        p_document_id => '5a000000-0000-4000-8000-0000000000d1',
        p_from => p_from, p_to => p_to, p_actions => p_actions,
        p_actor_type => p_actor_type, p_actor_user_id => p_actor_user_id,
        p_cursor_created_at => v_cursor_at, p_cursor_id => v_cursor_id,
        p_limit => p_limit
      ) e
    loop
      v_count := v_count + 1;
      v_cursor_at := r.created_at;
      v_cursor_id := r.id;
      return next r.id;
    end loop;
    exit when v_count < p_limit;
  end loop;
end;
$$;
grant execute on function pg_temp.walk_audit(text[], timestamptz, timestamptz, text, uuid, integer) to authenticated;

set local role authenticated;
set local request.jwt.claims = '{"sub":"5a000000-0000-4000-8000-000000000001","role":"authenticated"}';

create temporary table walked on commit drop as
select row_number() over () as n, w.id from pg_temp.walk_audit() as w(id);

select is((select count(*)::int from walked), 251, 'the owner reaches all 251 entries past the old 200-row read');
select is((select count(distinct id)::int from walked), 251, 'no entry appears twice across pages');
select is(
  (select count(*)::int from walked where id = '5a000000-0000-4000-8000-0000000003e8'),
  1,
  'the oldest seeded entry is reached'
);
select is(
  (
    select array_agg(id order by n)
    from walked
  ),
  (
    select array_agg(e.id order by e.created_at desc, e.id desc)
    from public.audit_events e
    where e.document_id = '5a000000-0000-4000-8000-0000000000d1'
      and public.audit_event_is_listed(e.event_type, e.resource_type, e.data_room_id, e.metadata)
  ),
  'pages of 50 follow (created_at desc, id desc) exactly, ties included'
);
select is(
  (select count(*)::int from pg_temp.walk_audit(p_limit => 7)),
  251,
  'a page size that splits every tie still gives every entry once'
);
select is(
  (select count(distinct w.id)::int from pg_temp.walk_audit(p_limit => 7) as w(id)),
  251,
  'and none twice'
);

-- Filters combine and clear.
select is(
  (select count(*)::int from pg_temp.walk_audit(p_actions => array['link.updated'])),
  125,
  'the action filter keeps only link updates'
);
select is(
  (select count(*)::int from pg_temp.walk_audit(
    p_actions => array['link.updated'],
    p_actor_type => 'member',
    p_actor_user_id => '5a000000-0000-4000-8000-000000000002')),
  25,
  'action and actor filters combine'
);
select is(
  (select count(*)::int from pg_temp.walk_audit(
    p_actions => array['link.updated'],
    p_actor_type => 'member',
    p_actor_user_id => '5a000000-0000-4000-8000-000000000002',
    p_from => timestamptz '2026-01-01 00:10:00+00',
    p_to => timestamptz '2026-01-01 00:20:00+00')),
  5,
  'a time range narrows the combination further (from inclusive, to exclusive)'
);
select is(
  (select count(*)::int from pg_temp.walk_audit()),
  251,
  'with the filters cleared every entry is back'
);
select throws_ok(
  $$ select * from public.list_audit_events(
       p_workspace_id => '5a000000-0000-4000-8000-0000000000a2',
       p_document_id => '5a000000-0000-4000-8000-0000000000d1',
       p_cursor_created_at => now()) $$,
  '22023',
  null,
  'a half cursor is refused'
);
reset role;

-- Other users get nothing, even by a direct call.
set local role authenticated;
set local request.jwt.claims = '{"sub":"5a000000-0000-4000-8000-000000000002","role":"authenticated"}';
select is((select count(*)::int from pg_temp.walk_audit()), 0, 'a workspace member who is not the owner gets no entries');
reset role;

set local role authenticated;
set local request.jwt.claims = '{"sub":"5a000000-0000-4000-8000-000000000003","role":"authenticated"}';
select is((select count(*)::int from pg_temp.walk_audit()), 0, 'the owner of another workspace gets no entries');
reset role;

set local role anon;
select throws_ok(
  $$ select * from public.list_audit_events(
       p_workspace_id => '5a000000-0000-4000-8000-0000000000a2',
       p_document_id => '5a000000-0000-4000-8000-0000000000d1') $$,
  '42501',
  null,
  'an anonymous caller cannot list audit entries'
);
reset role;

select * from finish();
rollback;
