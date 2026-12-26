begin;

select no_plan();

-- organize_document_for_caller: a new name, a new folder or both in one step,
-- or nothing at all. Everything rolls back.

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
  ('8d000000-0000-4000-8000-000000000001'::uuid, 'organize-owner@example.test'),
  ('8d000000-0000-4000-8000-000000000002'::uuid, 'organize-viewer@example.test')
) as person (id, email);
insert into public.workspaces (id, name, created_by)
values ('8d000000-0000-4000-8000-0000000000a1', 'Organize', '8d000000-0000-4000-8000-000000000001');
insert into public.workspace_subscriptions (workspace_id, plan_id, billing_interval, status)
values ('8d000000-0000-4000-8000-0000000000a1', 'max', 'month', 'active')
on conflict (workspace_id) do update set plan_id = 'max', status = 'active';
insert into public.data_rooms (id, workspace_id, name, created_by) values
  ('8d000000-0000-4000-8000-0000000000b1', '8d000000-0000-4000-8000-0000000000a1', 'Room', '8d000000-0000-4000-8000-000000000001'),
  ('8d000000-0000-4000-8000-0000000000b2', '8d000000-0000-4000-8000-0000000000a1', 'Other room', '8d000000-0000-4000-8000-000000000001');
insert into public.workspace_members (workspace_id, user_id, documents_access, data_rooms_access_all)
values ('8d000000-0000-4000-8000-0000000000a1', '8d000000-0000-4000-8000-000000000002', 'none', 'viewer');
insert into public.folders (id, workspace_id, data_room_id, name, created_by) values
  ('8d000000-0000-4000-8000-0000000000c1', '8d000000-0000-4000-8000-0000000000a1', '8d000000-0000-4000-8000-0000000000b1', 'Leases', '8d000000-0000-4000-8000-000000000001'),
  ('8d000000-0000-4000-8000-0000000000c2', '8d000000-0000-4000-8000-0000000000a1', '8d000000-0000-4000-8000-0000000000b2', 'Elsewhere', '8d000000-0000-4000-8000-000000000001');
insert into public.documents (id, workspace_id, data_room_id, folder_id, title, file_type, size_bytes, storage_path, created_by, conversion_status) values
  ('8d000000-0000-4000-8000-0000000000d1', '8d000000-0000-4000-8000-0000000000a1', '8d000000-0000-4000-8000-0000000000b1', null, 'scan0042.pdf', 'pdf', 10, 'workspaces/o/1.pdf', '8d000000-0000-4000-8000-000000000001', 'completed'),
  ('8d000000-0000-4000-8000-0000000000d2', '8d000000-0000-4000-8000-0000000000a1', '8d000000-0000-4000-8000-0000000000b1', null, 'copy.pdf', 'pdf', 10, 'workspaces/o/2.pdf', '8d000000-0000-4000-8000-000000000001', 'completed'),
  ('8d000000-0000-4000-8000-0000000000d3', '8d000000-0000-4000-8000-0000000000a1', '8d000000-0000-4000-8000-0000000000b1', null, 'memo.docx', 'docx', 10, 'workspaces/o/3.docx', '8d000000-0000-4000-8000-000000000001', 'pending');

-- One line. Everything not named is what the person saw.
create function pg_temp.line(
  doc text, title text default null, folder uuid default null, path text[] default null, move boolean default false,
  who uuid default '8d000000-0000-4000-8000-000000000001', seen_title text default null, seen_folder uuid default null, seen_path text default null
) returns jsonb language plpgsql as $$
declare d public.documents%rowtype;
begin
  select * into d from public.documents where id = ('8d000000-0000-4000-8000-0000000000' || doc)::uuid;
  return public.organize_document_for_caller(
    who, jsonb_build_object('type', 'member', 'userId', who), '8d000000-0000-4000-8000-0000000000a1', d.id,
    public.document_version_ref(d.workspace_id, d.id, coalesce(seen_path, d.storage_path)),
    coalesce(seen_title, d.title), coalesce(seen_folder, d.folder_id), title, move, folder, path);
end;
$$;
create function pg_temp.state() returns text language sql as $$
  select string_agg(d.title || '@' || coalesce(f.name, '-'), ', ' order by d.id)
    || ' | ' || (select count(*) from public.folders where data_room_id = '8d000000-0000-4000-8000-0000000000b1')
  from public.documents d left join public.folders f on f.id = d.folder_id
  where d.workspace_id = '8d000000-0000-4000-8000-0000000000a1';
$$;
create temporary table first_state on commit drop as select pg_temp.state() as s;

-- Refusals, each of which changes nothing -------------------------------------------------

select is(pg_temp.line('d1', 'New', who => '8d000000-0000-4000-8000-000000000002')->>'code', 'FORBIDDEN', 'a viewer cannot change a file');
select is(pg_temp.line('d1', 'New', seen_path => 'workspaces/o/older.pdf')->>'code', 'VERSION_CHANGED', 'a replaced file is refused');
select is(pg_temp.line('d1', 'New', seen_title => 'other.pdf')->>'code', 'NAME_CHANGED', 'a renamed file is refused');
select is(pg_temp.line('d1', 'New', seen_folder => '8d000000-0000-4000-8000-0000000000c1')->>'code', 'FOLDER_CHANGED', 'a moved file is refused');
select is(pg_temp.line('d1', 'a/b')->>'code', 'INVALID_NAME', 'a name with a slash is refused');
select is(pg_temp.line('d1', repeat('x', 201))->>'code', 'INVALID_NAME', 'and one of 201 characters');
select is(pg_temp.line('d1', '.pdf')->>'code', 'INVALID_NAME', 'and one that is only an ending');
select is(pg_temp.line('d1')->>'code', 'INVALID_INPUT', 'a line that asks for nothing is refused');
select is(pg_temp.line('d3', 'New')->>'code', 'DOCUMENT_PROCESSING', 'a file that is still converting is refused');
select is(pg_temp.line('d1', 'New', '8d000000-0000-4000-8000-0000000000c2', move => true)->>'code', 'NOT_FOUND', 'a folder of another room is no destination');
select is(pg_temp.line('d1', 'copy')->>'code', 'DOCUMENT_NAME_TAKEN', 'a taken name is refused');
select is(pg_temp.line('d1', 'New', path => array['A','B','C','D','E','F','G','H','I','J','K'], move => true)->>'code', 'INVALID_INPUT', '11 levels are refused');
select is(pg_temp.line('d1', 'New', path => array['Good', 'bad/name'], move => true)->>'code', 'INVALID_NAME', 'and a folder name with a slash');
select is(pg_temp.state(), (select s from first_state), 'none of them changed a file or left a folder');

-- A right that is lost, and a folder made for a line that is refused -------------------------

insert into public.documents (workspace_id, data_room_id, folder_id, title, file_type, size_bytes, storage_path, created_by, conversion_status)
values ('8d000000-0000-4000-8000-0000000000a1', '8d000000-0000-4000-8000-0000000000b1', '8d000000-0000-4000-8000-0000000000c1', 'Lease.pdf', 'pdf', 10, 'workspaces/o/4.pdf', '8d000000-0000-4000-8000-000000000001', 'completed');
create temporary table with_lease on commit drop as select pg_temp.state() as s;
select is(pg_temp.line('d1', 'lease.PDF', path => array['leases'], move => true)->>'code', 'DOCUMENT_NAME_TAKEN', 'move and name together are refused when the name is taken there');
select is(pg_temp.state(), (select s from with_lease), 'and neither happened');
create function pg_temp.refuse() returns trigger language plpgsql as $$
begin
  if new.title = 'Blocked.pdf' then raise unique_violation; end if;
  return new;
end;
$$;
create trigger block_line before update on public.documents for each row execute function pg_temp.refuse();
select is(pg_temp.line('d1', 'Blocked', path => array['Made for it', 'Deeper'], move => true)->>'code', 'DOCUMENT_NAME_TAKEN', 'a line refused after its folders were made');
select is(pg_temp.state(), (select s from with_lease), 'takes the folders back');
drop trigger block_line on public.documents;

-- The right goes while the line is at work, as when it waits for another line.
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, email_change, email_change_token_new, recovery_token
)
values (
  '00000000-0000-0000-0000-000000000000', '8d000000-0000-4000-8000-000000000003',
  'authenticated', 'authenticated', 'organize-editor@example.test', '', now(),
  '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(), now(), '', '', '', ''
);
insert into public.workspace_members (workspace_id, user_id, documents_access, data_rooms_access_all)
values ('8d000000-0000-4000-8000-0000000000a1', '8d000000-0000-4000-8000-000000000003', 'none', 'editor');
create function pg_temp.revoke() returns trigger language plpgsql as $$
begin
  if new.name = 'Too late' then
    update public.workspace_members set data_rooms_access_all = 'viewer'
    where user_id = '8d000000-0000-4000-8000-000000000003';
  end if;
  return new;
end;
$$;
create trigger revoke_in_between after insert on public.folders for each row execute function pg_temp.revoke();
select is(pg_temp.line('d1', 'Mine', path => array['Too late'], move => true, who => '8d000000-0000-4000-8000-000000000003')->>'code', 'FORBIDDEN', 'an editor whose right went meanwhile is refused');
select is(pg_temp.state(), (select s from with_lease), 'with no new name, place or folder');
drop trigger revoke_in_between on public.folders;
select is(pg_temp.line('d2', 'Still mine', who => '8d000000-0000-4000-8000-000000000003')->>'ok', 'true', 'an editor who has the right is not refused');
update public.documents set title = 'copy.pdf' where id = '8d000000-0000-4000-8000-0000000000d2';

-- Done, once ---------------------------------------------------------------------------------

create temporary table done on commit drop as
select pg_temp.line('d1', 'Lease 2026', path => array['Leases', 'Signed'], move => true) as answer;
select is((select answer->>'changed' from done), 'true', 'an accepted line changes the file');
select is((select jsonb_array_length(answer->'created_folders') from done), 1, 'and makes only the missing folder');
select is(
  (select d.title || '@' || f.name || '@' || p.name from public.documents d join public.folders f on f.id = d.folder_id join public.folders p on p.id = f.parent_folder_id where d.id = '8d000000-0000-4000-8000-0000000000d1'),
  'Lease 2026.pdf@Signed@Leases', 'name and place changed together, and the ending stayed');
select is(
  public.organize_document_for_caller(
    '8d000000-0000-4000-8000-000000000001', '{"type":"member","userId":"8d000000-0000-4000-8000-000000000001"}', '8d000000-0000-4000-8000-0000000000a1', '8d000000-0000-4000-8000-0000000000d1',
    public.document_version_ref('8d000000-0000-4000-8000-0000000000a1', '8d000000-0000-4000-8000-0000000000d1', 'workspaces/o/1.pdf'),
    'scan0042.pdf', null, 'Lease 2026', true, null, array['Leases', 'Signed'])->>'changed',
  'false', 'the same request again changes nothing');
select is((select count(*)::int from public.folders where name = 'Signed' and workspace_id = '8d000000-0000-4000-8000-0000000000a1'), 1, 'and makes no second folder');
select is(
  (select string_agg(public.audit_event_action(event_type, resource_type, metadata), ', ' order by public.audit_event_action(event_type, resource_type, metadata))
   from public.audit_events where document_id = '8d000000-0000-4000-8000-0000000000d1' and event_type = 'update'),
  'document.moved, document.renamed', 'the log has one entry for the name and one for the place');
select is(
  (select count(*)::int from public.audit_events where document_id = '8d000000-0000-4000-8000-0000000000d1' and event_type = 'update' and actor_user_id = '8d000000-0000-4000-8000-000000000001'),
  2, 'both name the member');

-- 1,000 folders ---------------------------------------------------------------------------------

insert into public.folders (workspace_id, data_room_id, name, created_by)
select '8d000000-0000-4000-8000-0000000000a1', '8d000000-0000-4000-8000-0000000000b1', 'F' || n, '8d000000-0000-4000-8000-000000000001'
from generate_series(1, 998) n;
select is(pg_temp.line('d2', path => array['One more'], move => true)->>'code', 'TOO_MANY_FOLDERS', 'the 1,001st folder is refused');
select is(pg_temp.line('d2', path => array['F7'], move => true)->>'ok', 'true', 'an existing one still works');

select ok(not has_function_privilege('authenticated', 'public.organize_document_for_caller(uuid, jsonb, uuid, uuid, text, text, uuid, text, boolean, uuid, text[])', 'execute'), 'only the server calls it');

select * from finish();
rollback;
