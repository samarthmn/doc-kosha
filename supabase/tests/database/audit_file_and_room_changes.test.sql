begin;

select plan(20);

-- Pre-AI: the owner's audit log shows when a document's file was replaced,
-- redacted or restored, and when a room's name or description changed.
-- Everything rolls back.

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, email_change, email_change_token_new, recovery_token
)
values (
  '00000000-0000-0000-0000-000000000000',
  '7a000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated',
  'audit-owner@example.test', '', now(),
  '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(),
  now(), '', '', '', ''
);

insert into public.workspaces (id, name, created_by)
values
  ('7a000000-0000-4000-8000-0000000000a1', 'Audit changes', '7a000000-0000-4000-8000-000000000001'),
  ('7a000000-0000-4000-8000-0000000000a2', 'Audit other', '7a000000-0000-4000-8000-000000000001');

-- Rooms can be edited only in a workspace with a plan.
delete from public.workspace_subscriptions
where workspace_id::text like '7a000000-0000-4000-8000-0000000000a%';
insert into public.workspace_subscriptions (
  workspace_id, plan_id, billing_interval, status, current_period_ends_at
)
values ('7a000000-0000-4000-8000-0000000000a1', 'essential', 'month', 'active', now() + interval '20 days');

insert into public.data_rooms (id, workspace_id, name, description, created_by)
values ('7a000000-0000-4000-8000-0000000000b1', '7a000000-0000-4000-8000-0000000000a1', 'Before', null, '7a000000-0000-4000-8000-000000000001');

insert into public.documents (id, workspace_id, data_room_id, title, file_type, size_bytes, storage_path, created_by)
values ('7a000000-0000-4000-8000-0000000000d1', '7a000000-0000-4000-8000-0000000000a1', '7a000000-0000-4000-8000-0000000000b1', 'Contract.pdf', 'pdf', 10, 'workspaces/7a000000-0000-4000-8000-0000000000a1/documents/contract.pdf', '7a000000-0000-4000-8000-000000000001');

-- File changes ------------------------------------------------------------------

select ok(public.record_document_file_audit('7a000000-0000-4000-8000-0000000000a1', '7a000000-0000-4000-8000-0000000000d1', 'redacted', '{"type":"member","userId":"7a000000-0000-4000-8000-000000000001"}'), 'a redaction is recorded');
select ok(public.record_document_file_audit('7a000000-0000-4000-8000-0000000000a1', '7a000000-0000-4000-8000-0000000000d1', 'restored', '{"type":"member","userId":"7a000000-0000-4000-8000-000000000001"}'), 'a restore is recorded');
select ok(public.record_document_file_audit('7a000000-0000-4000-8000-0000000000a1', '7a000000-0000-4000-8000-0000000000d1', 'replaced', '{"type":"key","ref":"key:abc","name":"Contract sync"}'), 'a replacement is recorded');
select ok(not public.record_document_file_audit('7a000000-0000-4000-8000-0000000000a2', '7a000000-0000-4000-8000-0000000000d1', 'redacted', '{"type":"member","userId":"7a000000-0000-4000-8000-000000000001"}'), 'a document of another workspace is not recorded');
select throws_ok(
  $$ select public.record_document_file_audit('7a000000-0000-4000-8000-0000000000a1', '7a000000-0000-4000-8000-0000000000d1', 'moved', '{"type":"unknown"}') $$,
  '22023', null, 'an unknown change is refused'
);
select ok(not has_function_privilege('authenticated', 'public.record_document_file_audit(uuid, uuid, text, jsonb)', 'execute'), 'a signed-in user cannot write entries');
select ok(not has_function_privilege('anon', 'public.record_document_file_audit(uuid, uuid, text, jsonb)', 'execute'), 'a visitor cannot write entries');
select ok(has_function_privilege('service_role', 'public.record_document_file_audit(uuid, uuid, text, jsonb)', 'execute'), 'the server can');

-- Room changes made in the app (a signed-in session) ------------------------------

set local role authenticated;
set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","role":"authenticated"}';

update public.data_rooms set name = 'After' where id = '7a000000-0000-4000-8000-0000000000b1';
update public.data_rooms set description = 'New text' where id = '7a000000-0000-4000-8000-0000000000b1';
update public.data_rooms set name = name, description = description where id = '7a000000-0000-4000-8000-0000000000b1';

create temporary table shown on commit drop as
select * from public.list_audit_events(
  p_workspace_id => '7a000000-0000-4000-8000-0000000000a1',
  p_data_room_id => '7a000000-0000-4000-8000-0000000000b1',
  p_limit => 200
);

select is((select count(*)::int from shown where action = 'document.redacted'), 1, 'the log shows the redaction');
select is((select count(*)::int from shown where action = 'document.restored'), 1, 'the log shows the restore');
select is((select count(*)::int from shown where action = 'document.replaced'), 1, 'the log shows the replacement');
select is((select count(*)::int from shown where action = 'document.renamed'), 0, 'a file change does not read as a rename');
select is((select resource_name from shown where action = 'document.redacted'), 'Contract.pdf', 'with the document''s name');
select is((select actor_user_id from shown where action = 'document.redacted'), '7a000000-0000-4000-8000-000000000001'::uuid, 'and the member who did it');
select is((select actor_name from shown where action = 'document.replaced'), 'Contract sync', 'or the API key''s name');
select is((select count(*)::int from shown where action = 'data_room.updated'), 2, 'a new name and a new description are one entry each; an unchanged save is none');
select is((select count(*)::int from shown where action = 'data_room.updated' and actor_user_id = '7a000000-0000-4000-8000-000000000001' and actor_type = 'member'), 2, 'room changes name the member');
select is(
  (select count(*)::int from public.list_audit_events(
    p_workspace_id => '7a000000-0000-4000-8000-0000000000a1',
    p_document_id => '7a000000-0000-4000-8000-0000000000d1',
    p_actions => array['document.redacted', 'document.restored'])),
  2, 'the document''s own log filters by the new actions'
);
reset role;
set local request.jwt.claims = '';

-- Room changes made through the API service --------------------------------------

select is(
  public.update_data_room_for_caller(
    '7a000000-0000-4000-8000-0000000000a1', '7a000000-0000-4000-8000-0000000000b1',
    '7a000000-0000-4000-8000-000000000001', '{"type":"key","ref":"key:abc"}',
    true, 'From the API', false, null) ->> 'ok',
  'true', 'the API service renames the room'
);
select is(
  (select count(*)::int from public.audit_events
   where data_room_id = '7a000000-0000-4000-8000-0000000000b1'
     and event_type = 'update' and resource_type = 'data_rooms' and actor_type = 'key'),
  1, 'and the change is recorded once, not twice'
);

select * from finish();
rollback;
