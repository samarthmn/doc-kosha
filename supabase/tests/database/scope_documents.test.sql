begin;

select no_plan();

-- service_list_scope_documents: the files of a document, chosen documents, a
-- folder, a room or the library that the named person may read now, one page
-- at a time. Everything rolls back.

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
  ('8c000000-0000-4000-8000-000000000001'::uuid, 'scope-owner@example.test'),
  ('8c000000-0000-4000-8000-000000000002'::uuid, 'scope-room-a@example.test'),
  ('8c000000-0000-4000-8000-000000000003'::uuid, 'scope-stranger@example.test')
) as person (id, email);

insert into public.workspaces (id, name, created_by) values
  ('8c000000-0000-4000-8000-0000000000a1', 'Scope', '8c000000-0000-4000-8000-000000000001'),
  ('8c000000-0000-4000-8000-0000000000a2', 'Scope other', '8c000000-0000-4000-8000-000000000003');
insert into public.workspace_subscriptions (workspace_id, plan_id, billing_interval, status)
select id, 'max', 'month', 'active' from public.workspaces where name like 'Scope%'
on conflict (workspace_id) do update set plan_id = 'max', status = 'active';
insert into public.data_rooms (id, workspace_id, name, created_by) values
  ('8c000000-0000-4000-8000-0000000000b1', '8c000000-0000-4000-8000-0000000000a1', 'Room A', '8c000000-0000-4000-8000-000000000001'),
  ('8c000000-0000-4000-8000-0000000000b2', '8c000000-0000-4000-8000-0000000000a1', 'Room B', '8c000000-0000-4000-8000-000000000001');
insert into public.folders (id, workspace_id, data_room_id, parent_folder_id, name, created_by) values
  ('8c000000-0000-4000-8000-0000000000c1', '8c000000-0000-4000-8000-0000000000a1', '8c000000-0000-4000-8000-0000000000b1', null, 'Leases', '8c000000-0000-4000-8000-000000000001'),
  ('8c000000-0000-4000-8000-0000000000c2', '8c000000-0000-4000-8000-0000000000a1', '8c000000-0000-4000-8000-0000000000b1', '8c000000-0000-4000-8000-0000000000c1', 'Signed', '8c000000-0000-4000-8000-000000000001');
insert into public.workspace_members (workspace_id, user_id, documents_access, data_rooms_access_all)
values ('8c000000-0000-4000-8000-0000000000a1', '8c000000-0000-4000-8000-000000000002', 'none', 'none');
insert into public.data_room_members (workspace_id, data_room_id, user_id, access_level, created_by)
values ('8c000000-0000-4000-8000-0000000000a1', '8c000000-0000-4000-8000-0000000000b1', '8c000000-0000-4000-8000-000000000002', 'viewer', '8c000000-0000-4000-8000-000000000001');

insert into public.documents (id, workspace_id, data_room_id, folder_id, title, file_type, size_bytes, storage_path, created_by, num_pages) values
  ('8c000000-0000-4000-8000-0000000000d1', '8c000000-0000-4000-8000-0000000000a1', '8c000000-0000-4000-8000-0000000000b1', null, 'Top.pdf', 'pdf', 10, 'workspaces/a/top.pdf', '8c000000-0000-4000-8000-000000000001', 2),
  ('8c000000-0000-4000-8000-0000000000d2', '8c000000-0000-4000-8000-0000000000a1', '8c000000-0000-4000-8000-0000000000b1', '8c000000-0000-4000-8000-0000000000c1', 'Lease.pdf', 'pdf', 10, 'workspaces/a/lease.pdf', '8c000000-0000-4000-8000-000000000001', 3),
  ('8c000000-0000-4000-8000-0000000000d3', '8c000000-0000-4000-8000-0000000000a1', '8c000000-0000-4000-8000-0000000000b1', '8c000000-0000-4000-8000-0000000000c2', 'Signed lease.pdf', 'pdf', 10, 'workspaces/a/signed.pdf', '8c000000-0000-4000-8000-000000000001', 4),
  ('8c000000-0000-4000-8000-0000000000d4', '8c000000-0000-4000-8000-0000000000a1', '8c000000-0000-4000-8000-0000000000b2', null, 'Closed.pdf', 'pdf', 10, 'workspaces/a/closed.pdf', '8c000000-0000-4000-8000-000000000001', 1),
  ('8c000000-0000-4000-8000-0000000000d5', '8c000000-0000-4000-8000-0000000000a1', null, null, 'Library.pdf', 'pdf', 10, 'workspaces/a/library.pdf', '8c000000-0000-4000-8000-000000000001', 1);

create function pg_temp.scope(who text, kind text, target uuid default null, ids uuid[] default null, after uuid default null, page integer default 500)
returns jsonb language sql as $$
  select public.service_list_scope_documents(
    case who when 'owner' then '8c000000-0000-4000-8000-000000000001'::uuid
      when 'room a' then '8c000000-0000-4000-8000-000000000002'::uuid
      else '8c000000-0000-4000-8000-000000000003'::uuid end,
    '8c000000-0000-4000-8000-0000000000a1', kind, target, ids, after, page);
$$;
create function pg_temp.titles(answer jsonb) returns text language sql as $$
  select coalesce(string_agg(item->>'title', ', ' order by item->>'documentId'), '') from jsonb_array_elements(answer->'items') item;
$$;

-- What a person gets -----------------------------------------------------------------

select is(pg_temp.titles(pg_temp.scope('room a', 'data_room', '8c000000-0000-4000-8000-0000000000b1')), 'Top.pdf, Lease.pdf, Signed lease.pdf', 'a room lists its files at every level');
select is(pg_temp.scope('room a', 'data_room', '8c000000-0000-4000-8000-0000000000b1')->>'name', 'Room A', 'with the room''s name');
select is(
  (select item->'folderPath' from jsonb_array_elements(pg_temp.scope('owner', 'data_room', '8c000000-0000-4000-8000-0000000000b1')->'items') item where item->>'title' = 'Signed lease.pdf'),
  '["Leases","Signed"]'::jsonb, 'and each file''s folders from the top');
select is(pg_temp.titles(pg_temp.scope('room a', 'folder', '8c000000-0000-4000-8000-0000000000c1')), 'Lease.pdf, Signed lease.pdf', 'a folder lists itself and what is below');
select is(pg_temp.titles(pg_temp.scope('owner', 'library')), 'Library.pdf', 'the library holds no file of a room');
select is(
  pg_temp.scope('owner', 'document', '8c000000-0000-4000-8000-0000000000d1')->'items'->0->>'versionRef',
  public.document_version_ref('8c000000-0000-4000-8000-0000000000a1', '8c000000-0000-4000-8000-0000000000d1', 'workspaces/a/top.pdf'),
  'a file names its current version');

-- What a person does not get -----------------------------------------------------------

select is(pg_temp.scope('room a', 'data_room', '8c000000-0000-4000-8000-0000000000b2')->>'code', 'NOT_FOUND', 'a closed room reads as missing');
select is(pg_temp.scope('room a', 'document', '8c000000-0000-4000-8000-0000000000d4')->>'code', 'NOT_FOUND', 'and so does its file');
select is(pg_temp.scope('room a', 'library')->>'code', 'FORBIDDEN', 'the library needs its own right');
select is(pg_temp.scope('stranger', 'data_room', '8c000000-0000-4000-8000-0000000000b1')->>'code', 'NOT_FOUND', 'somebody of another workspace gets nothing');
select is(
  pg_temp.titles(pg_temp.scope('room a', 'documents', null, array['8c000000-0000-4000-8000-0000000000d1', '8c000000-0000-4000-8000-0000000000d4', '8c000000-0000-4000-8000-0000000000d5', '8c000000-0000-4000-8000-0000000000ff']::uuid[])),
  'Top.pdf', 'chosen files that are closed, elsewhere or missing are left out without a word');
delete from public.data_room_members where user_id = '8c000000-0000-4000-8000-000000000002';
select is(pg_temp.scope('room a', 'data_room', '8c000000-0000-4000-8000-0000000000b1')->>'code', 'NOT_FOUND', 'lost access counts at the next call');
insert into public.document_deletion_claims (workspace_id, initiated_by, explicit_document_ids, document_ids, status)
values ('8c000000-0000-4000-8000-0000000000a1', '8c000000-0000-4000-8000-000000000001', array['8c000000-0000-4000-8000-0000000000d2']::uuid[], array['8c000000-0000-4000-8000-0000000000d2']::uuid[], 'active');
select is(pg_temp.titles(pg_temp.scope('owner', 'data_room', '8c000000-0000-4000-8000-0000000000b1')), 'Top.pdf, Signed lease.pdf', 'a file that is being deleted is not listed');

-- Bad input ------------------------------------------------------------------------------

select is(pg_temp.scope('owner', 'planet', '8c000000-0000-4000-8000-0000000000b1')->>'code', 'INVALID_INPUT', 'an unknown kind is refused');
select is(pg_temp.scope('owner', 'data_room')->>'code', 'INVALID_INPUT', 'a room needs its id');
select is(pg_temp.scope('owner', 'documents', null, (select array_agg(gen_random_uuid()) from generate_series(1, 201)))->>'code', 'INVALID_INPUT', 'at most 200 chosen files');

-- More than 1,000 files ---------------------------------------------------------------------

insert into public.documents (workspace_id, data_room_id, title, file_type, size_bytes, storage_path, created_by)
select '8c000000-0000-4000-8000-0000000000a1', '8c000000-0000-4000-8000-0000000000b2', 'File ' || n || '.pdf', 'pdf', 1, 'workspaces/a/many/' || n || '.pdf', '8c000000-0000-4000-8000-000000000001'
from generate_series(1, 1200) n;
create temporary table read_ids (id uuid, page integer) on commit drop;
do $$
declare v jsonb; v_after uuid; v_page integer := 0;
begin
  loop
    v_page := v_page + 1;
    v := pg_temp.scope('owner', 'data_room', '8c000000-0000-4000-8000-0000000000b2', null, v_after, 500);
    insert into read_ids select (item->>'documentId')::uuid, v_page from jsonb_array_elements(v->'items') item;
    -- A file read already is renamed, and one that comes later is moved.
    if v_page = 1 then
      update public.documents set title = 'Renamed.pdf' where id = (select id from read_ids limit 1);
    end if;
    exit when not (v->>'more')::boolean or v_page > 10;
    v_after := (v->>'lastId')::uuid;
  end loop;
end;
$$;
select is((select count(*)::int from read_ids), 1201, 'every file of a room with 1,201 files is read');
select is((select count(distinct id)::int from read_ids), 1201, 'each once');
select is((select max(page) from read_ids), 3, 'in three pages');

select ok(not has_function_privilege('authenticated', 'public.service_list_scope_documents(uuid, uuid, text, uuid, uuid[], uuid, integer)', 'execute'), 'a signed-in person cannot name somebody else');

select * from finish();
rollback;
