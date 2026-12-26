begin;

select no_plan();

-- The audit log of a whole workspace: moves, library folders and viewer lists
-- are written, every entry names who did it, and only the owner reads it.
-- Also: only the owner writes room access, an invitation is accepted in one
-- step, and a deleted room names who deleted it. Everything rolls back.

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, email_change, email_change_token_new, recovery_token
)
select
  '00000000-0000-0000-0000-000000000000', person.id, 'authenticated', 'authenticated',
  person.email, '', now(), '{"provider":"email","providers":["email"]}'::jsonb,
  '{}'::jsonb, now(), now(), '', '', '', ''
from (values
  ('8f000000-0000-4000-8000-000000000001'::uuid, 'log-owner@example.test'),
  ('8f000000-0000-4000-8000-000000000002'::uuid, 'log-editor@example.test'),
  ('8f000000-0000-4000-8000-000000000003'::uuid, 'log-invited@example.test')
) as person (id, email);
insert into public.profiles (id, full_name) values
  ('8f000000-0000-4000-8000-000000000001', 'Olga Owner'),
  ('8f000000-0000-4000-8000-000000000002', 'Edo Editor')
on conflict (id) do update set full_name = excluded.full_name;
insert into public.workspaces (id, name, created_by)
values ('8f000000-0000-4000-8000-0000000000a1', 'Log', '8f000000-0000-4000-8000-000000000001');
insert into public.workspace_subscriptions (workspace_id, plan_id, billing_interval, status)
values ('8f000000-0000-4000-8000-0000000000a1', 'max', 'month', 'active')
on conflict (workspace_id) do update set plan_id = 'max', status = 'active';
insert into public.data_rooms (id, workspace_id, name, created_by)
values ('8f000000-0000-4000-8000-0000000000b1', '8f000000-0000-4000-8000-0000000000a1', 'Room', '8f000000-0000-4000-8000-000000000001');
insert into public.workspace_members (workspace_id, user_id, documents_access, data_rooms_access_all)
values ('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-000000000002', 'editor', 'editor');
insert into public.folders (id, workspace_id, name, created_by) values
  ('8f000000-0000-4000-8000-0000000000c1', '8f000000-0000-4000-8000-0000000000a1', 'Old place', '8f000000-0000-4000-8000-000000000001'),
  ('8f000000-0000-4000-8000-0000000000c2', '8f000000-0000-4000-8000-0000000000a1', 'New place', '8f000000-0000-4000-8000-000000000001');
insert into public.documents (id, workspace_id, folder_id, title, file_type, size_bytes, storage_path, created_by)
values ('8f000000-0000-4000-8000-0000000000d1', '8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000c1', 'Plan.pdf', 'pdf', 10, 'workspaces/l/plan.pdf', '8f000000-0000-4000-8000-000000000001');
insert into public.links (id, workspace_id, document_id, created_by, name, open_once) values
  ('8f000000-0000-4000-8000-0000000000e1', '8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000d1', '8f000000-0000-4000-8000-000000000001', 'For Ana', false),
  ('8f000000-0000-4000-8000-0000000000e2', '8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000d1', '8f000000-0000-4000-8000-000000000001', 'Once', true);

create temporary table seen (id uuid) on commit drop;
grant all on seen to authenticated;
insert into seen select id from public.audit_events where workspace_id = '8f000000-0000-4000-8000-0000000000a1';
-- The entries since the last look, as the owner's screen lists them.
create function pg_temp.fresh() returns text language plpgsql as $$
declare v text; v_role text := current_user; v_claims text := current_setting('request.jwt.claims', true);
begin
  execute 'reset role';
  perform set_config('request.jwt.claims', '{"sub":"8f000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
  select string_agg(l.action || ' by ' || coalesce(l.actor_name, '?'), ', ' order by l.action, l.actor_name) into v
  from public.list_workspace_audit_events('8f000000-0000-4000-8000-0000000000a1', p_limit => 200) l
  where l.id not in (select id from seen);
  insert into seen select e.id from public.audit_events e
  where e.workspace_id = '8f000000-0000-4000-8000-0000000000a1' and e.id not in (select id from seen);
  perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
  return coalesce(v, '');
end;
$$;

-- Changes in the app, by a member's session ------------------------------------------------

set local role authenticated;
set local request.jwt.claims = '{"sub":"8f000000-0000-4000-8000-000000000002","role":"authenticated","email":"log-editor@example.test"}';
update public.documents set folder_id = '8f000000-0000-4000-8000-0000000000c2' where id = '8f000000-0000-4000-8000-0000000000d1';
reset role;
select is(pg_temp.fresh(), 'document.moved by Edo Editor', 'a move in the app is listed with the member''s name');
select is(
  (select metadata->>'from_folder' || ' > ' || (metadata->>'to_folder') from public.audit_events
   where document_id = '8f000000-0000-4000-8000-0000000000d1' and metadata->>'change' = 'move'),
  'Old place > New place', 'and from where to where');

set local role authenticated;
set local request.jwt.claims = '{"sub":"8f000000-0000-4000-8000-000000000002","role":"authenticated"}';
update public.documents set folder_id = null, title = 'Plan B.pdf' where id = '8f000000-0000-4000-8000-0000000000d1';
insert into public.folders (id, workspace_id, name, created_by) values ('8f000000-0000-4000-8000-0000000000c3', '8f000000-0000-4000-8000-0000000000a1', 'Drafts', '8f000000-0000-4000-8000-000000000002');
update public.folders set name = 'Finals' where id = '8f000000-0000-4000-8000-0000000000c3';
update public.folders set parent_folder_id = '8f000000-0000-4000-8000-0000000000c1' where id = '8f000000-0000-4000-8000-0000000000c3';
delete from public.folders where id = '8f000000-0000-4000-8000-0000000000c3';
reset role;
select is(
  pg_temp.fresh(),
  'document.moved by Edo Editor, document.renamed by Edo Editor, folder.created by Edo Editor, folder.deleted by Edo Editor, folder.moved by Edo Editor, folder.renamed by Edo Editor',
  'a new name and place are two entries, and folders of the library are listed');

-- A file that comes with another name is not a rename -------------------------------------------

update public.documents set title = 'Plan B (restored).pdf', storage_path = 'workspaces/l/plan-2.pdf' where id = '8f000000-0000-4000-8000-0000000000d1';
select is(pg_temp.fresh(), '', 'a restored or redacted file adds no "renamed" entry of its own');

-- Links ----------------------------------------------------------------------------------------

set local role authenticated;
set local request.jwt.claims = '{"sub":"8f000000-0000-4000-8000-000000000002","role":"authenticated"}';
select lives_ok($$ select public.replace_link_allowlist_rules('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000e1', array['ana@example.test','ben@example.test'], array[]::text[], array[]::uuid[], array[]::uuid[]) $$, 'an editor changes who may open a link');
select lives_ok($$ select public.replace_link_allowlist_rules('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000e1', array['ana@example.test','ben@example.test'], array[]::text[], array[]::uuid[], array[]::uuid[]) $$, 'and saves the same list again');
reset role;
select is(pg_temp.fresh(), 'link.viewers_changed by Edo Editor', 'a changed viewer list is one entry, an unchanged one is none');
select is(
  (select metadata->>'added_count' from public.audit_events where event_type = 'link_access_changed' and resource_id = '8f000000-0000-4000-8000-0000000000e1'),
  '2', 'that says how many were added');
set local request.jwt.claims = '';
update public.links set revoked_at = now() where id = '8f000000-0000-4000-8000-0000000000e2';
select is(pg_temp.fresh(), '', 'using up an open-once link is no "Updated link"');
update public.links set revoked_at = now() where id = '8f000000-0000-4000-8000-0000000000e1';
select is(pg_temp.fresh(), 'link.updated by ?', 'closing any other link still is');
update public.links set expires_at = now() + interval '3 days' where id = '8f000000-0000-4000-8000-0000000000e1';
select is(
  (select metadata->'old' ? 'expires_at' from public.audit_events
   where resource_id = '8f000000-0000-4000-8000-0000000000e1' and event_type = 'update' and metadata->'new' ? 'expires_at'),
  false, 'a first end date is in its entry, with none before');
select pg_temp.fresh();

-- Keys and connected agents ----------------------------------------------------------------------

select public.set_audit_actor('{"type":"agent","ref":"grant:abc","name":"Assistant (test)"}');
update public.documents set folder_id = '8f000000-0000-4000-8000-0000000000c1' where id = '8f000000-0000-4000-8000-0000000000d1';
insert into public.audit_events (workspace_id, event_type, resource_type, resource_id, actor_type, actor_ref, metadata)
values ('8f000000-0000-4000-8000-0000000000a1', 'insert', 'folders', gen_random_uuid(), 'agent', 'grant:abc', '{}');
select set_config('dockosha.audit_actor', '', true);
select is(pg_temp.fresh(), 'document.moved by Assistant (test), folder.created by Assistant (test)', 'an agent is shown by its name, also when a writer left it out');

-- An add-on's own entries
insert into public.audit_events (workspace_id, event_type, resource_type, actor_type, metadata)
values ('8f000000-0000-4000-8000-0000000000a1', 'thing_done', 'gadget', 'system', '{"addon":"sample","resource_name":"Gadget 1"}');
select is(split_part(pg_temp.fresh(), ' by ', 1), 'addon.thing_done', 'an add-on''s entry keeps its own name');

-- Only the owner reads -----------------------------------------------------------------------------

set local role authenticated;
set local request.jwt.claims = '{"sub":"8f000000-0000-4000-8000-000000000002","role":"authenticated"}';
select is((select count(*)::int from public.list_workspace_audit_events('8f000000-0000-4000-8000-0000000000a1')), 0, 'an editor reads nothing of the workspace''s log');
select is((select count(*)::int from public.list_workspace_audit_actors('8f000000-0000-4000-8000-0000000000a1')), 0, 'nor its actors');
set local request.jwt.claims = '{"sub":"8f000000-0000-4000-8000-000000000001","role":"authenticated"}';
select cmp_ok((select count(*)::int from public.list_workspace_audit_events('8f000000-0000-4000-8000-0000000000a1', p_limit => 200)), '>', 10, 'the owner reads it');
select is((select count(*)::int from public.list_workspace_audit_events('8f000000-0000-4000-8000-0000000000a1', p_actions => array['document.moved'])), 3, 'and filters it by action');
select is(
  (select count(*)::int from (
    with first_page as (select * from public.list_workspace_audit_events('8f000000-0000-4000-8000-0000000000a1', p_limit => 3)),
    last_row as (select created_at, id from first_page order by created_at, id limit 1)
    select l.id from last_row r cross join lateral public.list_workspace_audit_events('8f000000-0000-4000-8000-0000000000a1', p_cursor_created_at => r.created_at, p_cursor_id => r.id, p_limit => 200) l
    union all select id from first_page) pages),
  (select count(*)::int from public.list_workspace_audit_events('8f000000-0000-4000-8000-0000000000a1', p_limit => 200)),
  'pages neither repeat nor lose an entry');
reset role;
select ok(not has_function_privilege('anon', 'public.list_workspace_audit_events(uuid, timestamptz, timestamptz, text[], text, uuid, text, text, timestamptz, uuid, integer)', 'execute'), 'a visitor cannot call it');

-- Room access ----------------------------------------------------------------------------------------

set local role authenticated;
set local request.jwt.claims = '{"sub":"8f000000-0000-4000-8000-000000000002","role":"authenticated"}';
select throws_ok(
  $$ insert into public.data_room_members (workspace_id, data_room_id, user_id, access_level, created_by) values ('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000b1', '8f000000-0000-4000-8000-000000000002', 'editor', '8f000000-0000-4000-8000-000000000002') $$,
  '42501', null, 'a member who is not the owner gives nobody access to a room');
set local request.jwt.claims = '{"sub":"8f000000-0000-4000-8000-000000000001","role":"authenticated"}';
select lives_ok(
  $$ insert into public.data_room_members (workspace_id, data_room_id, user_id, access_level, created_by) values ('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000b1', '8f000000-0000-4000-8000-000000000002', 'viewer', '8f000000-0000-4000-8000-000000000001') $$,
  'the owner does, in their own session');
set local request.jwt.claims = '{"sub":"8f000000-0000-4000-8000-000000000002","role":"authenticated"}';
update public.data_room_members set access_level = 'editor' where user_id = '8f000000-0000-4000-8000-000000000002';
delete from public.data_room_members where user_id = '8f000000-0000-4000-8000-000000000002';
reset role;
select is((select access_level::text from public.data_room_members where user_id = '8f000000-0000-4000-8000-000000000002'), 'viewer', 'a member can neither raise nor remove their own access');
select is(pg_temp.fresh(), 'room_access.granted by Olga Owner', 'the log names the owner, not "unknown"');

-- An invitation -----------------------------------------------------------------------------------------

set local request.jwt.claims = '';
insert into public.workspace_invites (id, workspace_id, email, invited_by, expires_at, documents_access, data_rooms_access_all)
values ('8f000000-0000-4000-8000-0000000000f1', '8f000000-0000-4000-8000-0000000000a1', 'log-invited@example.test', '8f000000-0000-4000-8000-000000000001', now() + interval '1 day', 'none', 'none');
insert into public.workspace_invite_data_room_access (workspace_id, invite_id, data_room_id, access_level, created_by)
values ('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000f1', '8f000000-0000-4000-8000-0000000000b1', 'viewer', '8f000000-0000-4000-8000-000000000001');
select is(public.accept_workspace_invite('8f000000-0000-4000-8000-0000000000f1', '8f000000-0000-4000-8000-000000000002')->>'code', 'NOT_FOUND', 'an invitation for somebody else reads as missing');
select is(public.accept_workspace_invite('8f000000-0000-4000-8000-0000000000f1', '8f000000-0000-4000-8000-000000000003')->>'ok', 'true', 'the invited person accepts');
select is((select access_level::text from public.data_room_members where user_id = '8f000000-0000-4000-8000-000000000003'), 'viewer', 'and gets the room');
select is(public.accept_workspace_invite('8f000000-0000-4000-8000-0000000000f1', '8f000000-0000-4000-8000-000000000003')->>'code', 'NOT_OPEN', 'once');
select is((select actor_user_id from public.audit_events where event_type = 'insert' and resource_type = 'data_room_members' and workspace_id = '8f000000-0000-4000-8000-0000000000a1' and metadata->'new'->>'user_id' = '8f000000-0000-4000-8000-000000000003'), '8f000000-0000-4000-8000-000000000003'::uuid, 'the log names who accepted');
select pg_temp.fresh();

-- A deleted room ------------------------------------------------------------------------------------------

insert into public.folders (workspace_id, data_room_id, name, created_by)
values ('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000b1', 'In the room', '8f000000-0000-4000-8000-000000000001');
select pg_temp.fresh();
select throws_ok(
  $$ select * from public.delete_data_room_for_member('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000b1', '8f000000-0000-4000-8000-000000000003') $$,
  'P0002', null, 'a viewer cannot delete a room');
select lives_ok(
  $$ select * from public.delete_data_room_for_member('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000b1', '8f000000-0000-4000-8000-000000000002') $$,
  'an editor can');
select is(pg_temp.fresh(), 'folder.deleted by Edo Editor, room_access.revoked by Edo Editor, room_access.revoked by Edo Editor', 'and is named in every entry that goes with it');

select * from finish();
rollback;
