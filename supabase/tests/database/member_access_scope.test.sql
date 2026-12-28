begin;

-- Who may read what belongs to a document or a data room.
--
-- One rule, "may this person open this document", decides it everywhere: the
-- owner opens everything, a member opens the workspace's own documents with
-- documents_access, and a room's documents with access to that room. Every
-- table that holds versions, comments, viewer data or access lists follows
-- it. Everything rolls back.
--
-- The workspace has three files: Library.pdf (no room), Room A file.pdf and
-- Room B file.pdf. A row that belongs to one of them carries its label:
-- 'library', 'room-a' or 'room-b'.

select no_plan();

-- People ---------------------------------------------------------------------

create temporary table people (
  who text primary key,
  id uuid not null,
  documents_access public.access_level,
  data_rooms_access_all public.access_level,
  room_a_access public.access_level
) on commit drop;

insert into people values
  ('owner',         '92000000-0000-4000-8000-000000000001', null, null, null),
  ('no access',     '92000000-0000-4000-8000-000000000002', 'none', 'none', null),
  ('library',       '92000000-0000-4000-8000-000000000003', 'viewer', 'none', null),
  ('room a',        '92000000-0000-4000-8000-000000000004', 'none', 'none', 'viewer'),
  ('everything',    '92000000-0000-4000-8000-000000000005', 'viewer', 'viewer', null),
  ('room a editor', '92000000-0000-4000-8000-000000000006', 'none', 'none', 'editor'),
  ('doc editor',    '92000000-0000-4000-8000-000000000007', 'editor', 'none', null),
  ('outsider',      '92000000-0000-4000-8000-000000000008', null, null, null);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, email_change, email_change_token_new, recovery_token
)
select
  '00000000-0000-0000-0000-000000000000', id, 'authenticated', 'authenticated',
  replace(who, ' ', '-') || '@member-access.test', '', now(),
  '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(), now(),
  '', '', '', ''
from people;

insert into public.workspaces (id, name, created_by)
values (
  '92000000-0000-4000-8000-000000000010',
  'Member Access Test',
  '92000000-0000-4000-8000-000000000001'
);

insert into public.workspace_subscriptions (
  workspace_id, plan_id, billing_interval, status, trial_started_at, trial_ends_at
)
values (
  '92000000-0000-4000-8000-000000000010', 'essential', 'month', 'trialing',
  now() - interval '1 day', now() + interval '13 days'
);

insert into public.data_rooms (id, workspace_id, created_by, name)
values
  ('92000000-0000-4000-8000-0000000000a0', '92000000-0000-4000-8000-000000000010',
   '92000000-0000-4000-8000-000000000001', 'Room A'),
  ('92000000-0000-4000-8000-0000000000b0', '92000000-0000-4000-8000-000000000010',
   '92000000-0000-4000-8000-000000000001', 'Room B');

insert into public.workspace_members (
  workspace_id, user_id, documents_access, data_rooms_access_all
)
select '92000000-0000-4000-8000-000000000010', id, documents_access, data_rooms_access_all
from people
where documents_access is not null;

insert into public.data_room_members (workspace_id, data_room_id, user_id, access_level)
select
  '92000000-0000-4000-8000-000000000010', '92000000-0000-4000-8000-0000000000a0',
  id, room_a_access
from people
where room_a_access is not null;

-- Files, links and everything that belongs to them ----------------------------

create temporary table files (
  label text primary key,
  document_id uuid not null,
  data_room_id uuid,
  -- The library file's link is a document link, a room file's a room link.
  link_id uuid not null
) on commit drop;

insert into files values
  ('library', '92000000-0000-4000-8000-0000000000d1', null,
   '92000000-0000-4000-8000-0000000000e1'),
  ('room-a', '92000000-0000-4000-8000-0000000000d2', '92000000-0000-4000-8000-0000000000a0',
   '92000000-0000-4000-8000-0000000000e2'),
  ('room-b', '92000000-0000-4000-8000-0000000000d3', '92000000-0000-4000-8000-0000000000b0',
   '92000000-0000-4000-8000-0000000000e3');

grant select on people, files to authenticated;

insert into public.documents (
  id, workspace_id, created_by, title, file_type, storage_path, size_bytes, data_room_id
)
select
  document_id, '92000000-0000-4000-8000-000000000010',
  '92000000-0000-4000-8000-000000000001', label, 'pdf',
  'workspaces/92000000-0000-4000-8000-000000000010/' || label || '.pdf', 10, data_room_id
from files;

insert into public.document_versions (
  workspace_id, document_id, source_scope_data_room_id, title, file_type,
  storage_path, conversion_status, size_bytes
)
select
  '92000000-0000-4000-8000-000000000010', document_id, data_room_id, label, 'pdf',
  'workspaces/92000000-0000-4000-8000-000000000010/' || label || '-old.pdf',
  'completed', 10
from files;

insert into public.links (id, workspace_id, document_id, data_room_id, created_by, name)
select
  link_id, '92000000-0000-4000-8000-000000000010',
  case when data_room_id is null then document_id end, data_room_id,
  '92000000-0000-4000-8000-000000000001', label
from files;

insert into public.comment_threads (
  id, workspace_id, link_id, document_id, page_number, anchor
)
select
  link_id, '92000000-0000-4000-8000-000000000010', link_id, document_id, 1,
  '{"rects":[]}'::jsonb
from files;

insert into public.comment_messages (
  workspace_id, link_id, thread_id, body, author_type, author_key, author_label, author_color
)
select
  '92000000-0000-4000-8000-000000000010', link_id, link_id, label,
  'verified_email', label, label, 'chart-1'
from files;

-- Signatures and questions of a room belong to the room, not to a file.
insert into public.nda_signatures (
  workspace_id, document_id, data_room_id, link_id, full_name, email, signed_pdf_path
)
select
  '92000000-0000-4000-8000-000000000010',
  case when data_room_id is null then document_id end, data_room_id, link_id,
  label, label || '@viewer.test',
  'workspaces/92000000-0000-4000-8000-000000000010/ndas/' || label || '.pdf'
from files;

insert into public.feedback (
  workspace_id, link_id, resource_type, resource_id, submission, viewer_email
)
select
  '92000000-0000-4000-8000-000000000010'::uuid, link_id, 'document'::public.resource_type, document_id,
  '{}'::jsonb, label
from files
union all
select
  '92000000-0000-4000-8000-000000000010'::uuid, null, 'data_room'::public.resource_type, data_room_id,
  '{}'::jsonb, label
from files
where data_room_id is not null;

insert into public.qas (workspace_id, link_id, resource_type, resource_id, question)
select
  '92000000-0000-4000-8000-000000000010', null,
  (case when data_room_id is null then 'document' else 'data_room' end)::public.resource_type,
  coalesce(data_room_id, document_id), label
from files;

insert into public.analytics_v2_resources_daily (
  workspace_id, resource_type, resource_id, link_id, document_id, content_path, day, total_views
)
select
  '92000000-0000-4000-8000-000000000010'::uuid, 'document'::public.resource_type, document_id, link_id, document_id,
  label, current_date, 1
from files
union all
select
  '92000000-0000-4000-8000-000000000010'::uuid, 'data_room'::public.resource_type, data_room_id, link_id, null,
  label, current_date, 1
from files
where data_room_id is not null;

insert into public.analytics_v2_resource_viewers_daily (
  workspace_id, resource_type, resource_id, link_id, document_id, content_path, day,
  viewer_key, viewer_email, view_count
)
select
  '92000000-0000-4000-8000-000000000010'::uuid, 'document'::public.resource_type, document_id, link_id, document_id,
  label, current_date, label, label || '@viewer.test', 1
from files
union all
-- A view of a room's file is a view of the room too; its viewers are counted
-- from these rows.
select
  '92000000-0000-4000-8000-000000000010'::uuid, 'data_room'::public.resource_type, data_room_id, link_id, null,
  label, current_date, label, label || '@viewer.test', 1
from files
where data_room_id is not null;

insert into public.analytics_v2_viewer_state (
  workspace_id, resource_type, resource_id, link_id, viewer_key, viewer_email
)
select
  '92000000-0000-4000-8000-000000000010'::uuid, 'document'::public.resource_type, document_id, link_id, label,
  label || '@viewer.test'
from files
union all
select
  '92000000-0000-4000-8000-000000000010'::uuid, 'data_room'::public.resource_type, data_room_id, link_id, label,
  label || '@viewer.test'
from files
where data_room_id is not null;

insert into public.analytics_v2_document_pages_daily (
  workspace_id, document_id, link_id, content_path, day, page_number, total_time_ms
)
select '92000000-0000-4000-8000-000000000010', document_id, link_id, label, current_date, 1, 1
from files;

insert into public.analytics_v2_session_pages_daily (
  workspace_id, document_id, link_id, content_path, day, session_id, page_number
)
select '92000000-0000-4000-8000-000000000010', document_id, link_id, label, current_date, 's', 1
from files;

insert into public.analytics_v2_media_sections_daily (
  workspace_id, document_id, link_id, content_path, day, section_offset, total_time_ms
)
select '92000000-0000-4000-8000-000000000010', document_id, link_id, label, current_date, 0, 1
from files;

insert into public.analytics_v2_viewer_pages_daily (
  workspace_id, document_id, link_id, content_path, day, viewer_key, viewer_email,
  page_number, total_time_ms
)
select
  '92000000-0000-4000-8000-000000000010', document_id, link_id, label, current_date,
  label, label || '@viewer.test', 1, 1
from files;

insert into public.analytics_v2_document_country_daily (
  workspace_id, document_id, content_path, day, country_code, total_views
)
select '92000000-0000-4000-8000-000000000010', document_id, label, current_date, 'IN', 1
from files;

insert into public.analytics_v2_link_country_daily (
  workspace_id, link_id, content_path, day, country_code, total_views
)
select '92000000-0000-4000-8000-000000000010', link_id, label, current_date, 'IN', 1
from files;

-- The first generation of analytics tables.
insert into public.analytics_resources (
  workspace_id, resource_type, resource_id, link_id, document_id, resource_category
)
select
  '92000000-0000-4000-8000-000000000010', 'document', document_id, link_id, document_id, 'doc'
from files;
insert into public.analytics_resource_viewers (
  workspace_id, resource_type, resource_id, link_id, document_id, resource_category,
  viewer_key, viewer_email
)
select
  '92000000-0000-4000-8000-000000000010', 'document', document_id, link_id, document_id, 'doc',
  label, label || '@viewer.test'
from files;
insert into public.analytics_document_pages (workspace_id, document_id, link_id, page_number)
select '92000000-0000-4000-8000-000000000010', document_id, link_id, 1 from files;
insert into public.analytics_viewer_pages (
  workspace_id, document_id, link_id, viewer_key, page_number
)
select '92000000-0000-4000-8000-000000000010', document_id, link_id, label, 1 from files;
insert into public.analytics_media_sections (workspace_id, document_id, link_id, section_offset)
select '92000000-0000-4000-8000-000000000010', document_id, link_id, 0 from files;
insert into public.analytics_link_country_views (workspace_id, link_id, country_code, total_views)
select '92000000-0000-4000-8000-000000000010', link_id, 'IN', 1 from files;
insert into public.analytics_document_country_views (workspace_id, country_code, total_views)
values ('92000000-0000-4000-8000-000000000010', 'IN', 3);

-- User groups, presets and the access lists of each link.
insert into public.workspace_user_groups (id, workspace_id, name, created_by)
values (
  '92000000-0000-4000-8000-0000000000f0', '92000000-0000-4000-8000-000000000010',
  'Investors', '92000000-0000-4000-8000-000000000001'
);
insert into public.workspace_user_group_emails (workspace_id, group_id, email, created_by)
values (
  '92000000-0000-4000-8000-000000000010', '92000000-0000-4000-8000-0000000000f0',
  'investor@viewer.test', '92000000-0000-4000-8000-000000000001'
);
insert into public.link_presets (id, workspace_id, name, settings_json, created_by)
values (
  '92000000-0000-4000-8000-0000000000f1', '92000000-0000-4000-8000-000000000010',
  'Preset', '{}'::jsonb, '92000000-0000-4000-8000-000000000001'
);
insert into public.link_preset_allowed_emails (workspace_id, preset_id, email, created_by)
values ('92000000-0000-4000-8000-000000000010', '92000000-0000-4000-8000-0000000000f1',
  'allowed@viewer.test', '92000000-0000-4000-8000-000000000001');
insert into public.link_preset_blocked_emails (workspace_id, preset_id, email, created_by)
values ('92000000-0000-4000-8000-000000000010', '92000000-0000-4000-8000-0000000000f1',
  'blocked@viewer.test', '92000000-0000-4000-8000-000000000001');
insert into public.link_preset_allowed_groups (workspace_id, preset_id, group_id, created_by)
values ('92000000-0000-4000-8000-000000000010', '92000000-0000-4000-8000-0000000000f1',
  '92000000-0000-4000-8000-0000000000f0', '92000000-0000-4000-8000-000000000001');
insert into public.link_preset_blocked_groups (workspace_id, preset_id, group_id, created_by)
values ('92000000-0000-4000-8000-000000000010', '92000000-0000-4000-8000-0000000000f1',
  '92000000-0000-4000-8000-0000000000f0', '92000000-0000-4000-8000-000000000001');

insert into public.link_allowed_emails (workspace_id, link_id, email, created_by)
select '92000000-0000-4000-8000-000000000010', link_id, label || '@viewer.test',
  '92000000-0000-4000-8000-000000000001' from files;
insert into public.link_blocked_emails (workspace_id, link_id, email, created_by)
select '92000000-0000-4000-8000-000000000010', link_id, label || '@viewer.test',
  '92000000-0000-4000-8000-000000000001' from files;
insert into public.link_allowed_groups (workspace_id, link_id, group_id, created_by)
select '92000000-0000-4000-8000-000000000010', link_id, '92000000-0000-4000-8000-0000000000f0',
  '92000000-0000-4000-8000-000000000001' from files;
insert into public.link_blocked_groups (workspace_id, link_id, group_id, created_by)
select '92000000-0000-4000-8000-000000000010', link_id, '92000000-0000-4000-8000-0000000000f0',
  '92000000-0000-4000-8000-000000000001' from files;

insert into public.folders (id, workspace_id, data_room_id, name, created_by)
select
  overlay(link_id::text placing 'c' from 35 for 1)::uuid,
  '92000000-0000-4000-8000-000000000010', data_room_id, label,
  '92000000-0000-4000-8000-000000000001'
from files;

insert into public.link_alc_allowed_emails (workspace_id, link_id, email, created_by)
select '92000000-0000-4000-8000-000000000010', link_id, label || '@viewer.test',
  '92000000-0000-4000-8000-000000000001' from files where data_room_id is not null;
insert into public.link_alc_allowed_groups (workspace_id, link_id, group_id, created_by)
select '92000000-0000-4000-8000-000000000010', link_id, '92000000-0000-4000-8000-0000000000f0',
  '92000000-0000-4000-8000-000000000001' from files where data_room_id is not null;
insert into public.link_alc_allowed_folders_emails (workspace_id, link_id, folder_id, email, created_by)
select '92000000-0000-4000-8000-000000000010', link_id,
  overlay(link_id::text placing 'c' from 35 for 1)::uuid, label || '@viewer.test',
  '92000000-0000-4000-8000-000000000001' from files where data_room_id is not null;
insert into public.link_alc_allowed_folders_groups (workspace_id, link_id, folder_id, group_id, created_by)
select '92000000-0000-4000-8000-000000000010', link_id,
  overlay(link_id::text placing 'c' from 35 for 1)::uuid, '92000000-0000-4000-8000-0000000000f0',
  '92000000-0000-4000-8000-000000000001' from files where data_room_id is not null;
insert into public.link_alc_allowed_documents_emails (workspace_id, link_id, document_id, email, created_by)
select '92000000-0000-4000-8000-000000000010', link_id, document_id, label || '@viewer.test',
  '92000000-0000-4000-8000-000000000001' from files where data_room_id is not null;
insert into public.link_alc_allowed_documents_groups (workspace_id, link_id, document_id, group_id, created_by)
select '92000000-0000-4000-8000-000000000010', link_id, document_id,
  '92000000-0000-4000-8000-0000000000f0', '92000000-0000-4000-8000-000000000001'
from files where data_room_id is not null;

-- Running a statement as one of the people ------------------------------------

create function pg_temp.as_person(p_who text, p_sql text)
returns text
language plpgsql
as $$
declare
  v_result text;
begin
  perform set_config(
    'request.jwt.claims',
    json_build_object(
      'sub', (select id from people where who = p_who), 'role', 'authenticated'
    )::text,
    true
  );
  perform set_config('role', 'authenticated', true);
  execute p_sql into v_result;
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
  return coalesce(v_result, '');
end;
$$;

-- The files each person may open.
create temporary table expected (who text primary key, labels text not null) on commit drop;
insert into expected values
  ('owner', 'library,room-a,room-b'),
  ('no access', ''),
  ('library', 'library'),
  ('room a', 'room-a'),
  ('everything', 'library,room-a,room-b'),
  ('room a editor', 'room-a'),
  ('doc editor', 'library'),
  ('outsider', '');

-- Tables ----------------------------------------------------------------------

create temporary table readable (what text primary key, source text not null) on commit drop;
insert into readable values
  ('documents', 'select id as document_id from public.documents'),
  ('document_versions', 'select document_id from public.document_versions'),
  ('comment_threads', 'select document_id from public.comment_threads'),
  ('analytics_resources', 'select document_id from public.analytics_resources'),
  ('analytics_resource_viewers', 'select document_id from public.analytics_resource_viewers'),
  ('analytics_document_pages', 'select document_id from public.analytics_document_pages'),
  ('analytics_viewer_pages', 'select document_id from public.analytics_viewer_pages'),
  ('analytics_media_sections', 'select document_id from public.analytics_media_sections');

select is(
  pg_temp.as_person(expected.who, format(
    'select string_agg(distinct files.label, '','' order by files.label)
     from (%s) as seen join files using (document_id)', readable.source)),
  expected.labels,
  format('%s: %s follows access to the document', expected.who, readable.what)
)
from expected cross join readable
order by readable.what, expected.who;

delete from readable;
insert into readable values
  ('comment_messages', 'select body as label from public.comment_messages'),
  ('nda_signatures', 'select full_name as label from public.nda_signatures'),
  ('feedback', 'select viewer_email as label from public.feedback'),
  ('qas', 'select question as label from public.qas'),
  ('analytics_v2_resources_daily', 'select content_path as label from public.analytics_v2_resources_daily'),
  ('analytics_v2_resource_viewers_daily', 'select content_path as label from public.analytics_v2_resource_viewers_daily'),
  ('analytics_v2_viewer_state', 'select viewer_key as label from public.analytics_v2_viewer_state'),
  ('analytics_v2_document_pages_daily', 'select content_path as label from public.analytics_v2_document_pages_daily'),
  ('analytics_v2_session_pages_daily', 'select content_path as label from public.analytics_v2_session_pages_daily'),
  ('analytics_v2_media_sections_daily', 'select content_path as label from public.analytics_v2_media_sections_daily'),
  ('analytics_v2_viewer_pages_daily', 'select content_path as label from public.analytics_v2_viewer_pages_daily'),
  ('analytics_v2_document_country_daily', 'select content_path as label from public.analytics_v2_document_country_daily'),
  ('analytics_v2_link_country_daily', 'select content_path as label from public.analytics_v2_link_country_daily'),
  ('link_allowed_emails', 'select split_part(email, ''@'', 1) as label from public.link_allowed_emails'),
  ('link_blocked_emails', 'select split_part(email, ''@'', 1) as label from public.link_blocked_emails');

select is(
  pg_temp.as_person(expected.who, format(
    'select string_agg(distinct seen.label, '','' order by seen.label) from (%s) as seen',
    readable.source)),
  expected.labels,
  format('%s: %s follows access to the document or room', expected.who, readable.what)
)
from expected cross join readable
order by readable.what, expected.who;

delete from readable;
insert into readable
select name, format('select link_id from public.%I', name)
from unnest(array[
  'links', 'link_allowed_groups', 'link_blocked_groups', 'analytics_link_country_views'
]) as name;

select is(
  pg_temp.as_person(expected.who, format(
    'select string_agg(distinct files.label, '','' order by files.label)
     from (%s) as seen join files using (link_id)',
    replace(readable.source, 'link_id from public.links', 'id as link_id from public.links'))),
  expected.labels,
  format('%s: %s follows access to the link''s document or room', expected.who, readable.what)
)
from expected cross join readable
order by readable.what, expected.who;

-- Room links only.
delete from readable;
insert into readable
select name, format('select link_id from public.%I', name)
from unnest(array[
  'link_alc_allowed_emails', 'link_alc_allowed_groups',
  'link_alc_allowed_folders_emails', 'link_alc_allowed_folders_groups',
  'link_alc_allowed_documents_emails', 'link_alc_allowed_documents_groups'
]) as name;

select is(
  pg_temp.as_person(expected.who, format(
    'select string_agg(distinct files.label, '','' order by files.label)
     from (%s) as seen join files using (link_id)', readable.source)),
  array_to_string(array_remove(string_to_array(expected.labels, ','), 'library'), ','),
  format('%s: %s follows access to the room', expected.who, readable.what)
)
from expected cross join readable
order by readable.what, expected.who;

-- Workspace-wide views per country name no file: only for who sees every file.
select is(
  pg_temp.as_person(who, 'select count(*)::text from public.analytics_document_country_views'),
  case when who in ('owner', 'everything') then '1' else '0' end,
  who || ': workspace-wide country totals need access to every file'
)
from people;

-- User groups and presets are for the people who edit a link's access: the
-- owner, document editors and room editors.
select is(
  pg_temp.as_person(people.who, format('select count(*)::text from public.%I', name)),
  case when people.who in ('owner', 'room a editor', 'doc editor') then '1' else '0' end,
  format('%s: %s is for people who edit link access', people.who, name)
)
from people
cross join unnest(array[
  'workspace_user_groups', 'workspace_user_group_emails', 'link_presets',
  'link_preset_allowed_emails', 'link_preset_blocked_emails',
  'link_preset_allowed_groups', 'link_preset_blocked_groups'
]) as name
order by name, people.who;

-- The helpers say the same as the documents policy.
select is(
  pg_temp.as_person(who, $sql$
    select string_agg(label, ',' order by label) from files
    where public.can_access_document('92000000-0000-4000-8000-000000000010', document_id)
  $sql$),
  labels,
  who || ': can_access_document agrees with the documents policy'
)
from expected;

select is(
  pg_temp.as_person(who, $sql$
    select string_agg(label, ',' order by label) from files
    where document_id in (select id from public.accessible_document_ids())
  $sql$),
  labels,
  who || ': accessible_document_ids agrees with the documents policy'
)
from expected;

select is(
  pg_temp.as_person(who, $sql$
    select string_agg(label, ',' order by label) from files
    where public.can_access_document('92000000-0000-4000-8000-000000000099', document_id)
  $sql$),
  '',
  who || ': a document is never opened under another workspace''s id'
)
from expected;

-- Changing a version needs edit rights on its document.
select is(
  pg_temp.as_person(who, $sql$
    with changed as (
      update public.document_versions set title = title returning document_id
    )
    select string_agg(label, ',' order by label) from changed join files using (document_id)
  $sql$),
  case who
    when 'owner' then 'library,room-a,room-b'
    when 'room a editor' then 'room-a'
    when 'doc editor' then 'library'
    else ''
  end,
  who || ': versions change only with edit rights on the document'
)
from people;

-- What a link, a file or an access list names ---------------------------------------
--
-- A row may name only what the person may edit, in the row's own workspace.
-- "outsider" owns a workspace of their own, with Room C and one watermark.

insert into public.workspaces (id, name, created_by)
values (
  '92000000-0000-4000-8000-000000000020', 'Another Workspace',
  '92000000-0000-4000-8000-000000000008'
);
insert into public.workspace_subscriptions (
  workspace_id, plan_id, billing_interval, status, trial_started_at, trial_ends_at
)
values (
  '92000000-0000-4000-8000-000000000020', 'essential', 'month', 'trialing',
  now() - interval '1 day', now() + interval '13 days'
);
insert into public.data_rooms (id, workspace_id, created_by, name)
values (
  '92000000-0000-4000-8000-0000000000c0', '92000000-0000-4000-8000-000000000020',
  '92000000-0000-4000-8000-000000000008', 'Room C'
);
insert into public.folders (id, workspace_id, data_room_id, name, created_by)
values (
  '92000000-0000-4000-8000-0000000000cf', '92000000-0000-4000-8000-000000000020',
  '92000000-0000-4000-8000-0000000000c0', 'Folder C', '92000000-0000-4000-8000-000000000008'
);
insert into public.links (id, workspace_id, data_room_id, created_by, name)
values (
  '92000000-0000-4000-8000-0000000000e9', '92000000-0000-4000-8000-000000000020',
  '92000000-0000-4000-8000-0000000000c0', '92000000-0000-4000-8000-000000000008', 'room-c'
);
insert into public.watermarks (id, workspace_id, name, definition)
values
  ('92000000-0000-4000-8000-0000000000f8', '92000000-0000-4000-8000-000000000010', 'Main', '{}'::jsonb),
  ('92000000-0000-4000-8000-0000000000f9', '92000000-0000-4000-8000-000000000020', 'Another', '{}'::jsonb);

-- Runs one write as a person, always undoes it, and says how it went.
create function pg_temp.attempt(p_who text, p_sql text)
returns text
language plpgsql
as $$
declare
  v_rows bigint;
  v_answer text;
begin
  perform set_config(
    'request.jwt.claims',
    json_build_object(
      'sub', (select id from people where who = p_who), 'role', 'authenticated'
    )::text,
    true
  );
  perform set_config('role', 'authenticated', true);
  begin
    execute p_sql;
    get diagnostics v_rows = row_count;
    raise exception using errcode = 'UNDO1',
      message = case when v_rows > 0 then 'allowed' else 'no rows' end;
  exception
    when sqlstate 'UNDO1' then v_answer := sqlerrm;
    when insufficient_privilege then v_answer := 'refused';
  end;
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
  return v_answer;
end;
$$;

-- What each person may edit in the first workspace.
create temporary table editable (who text primary key, labels text[] not null) on commit drop;
insert into editable values
  ('owner', array['library', 'room-a', 'room-b']),
  ('no access', '{}'),
  ('library', '{}'),
  ('room a', '{}'),
  ('everything', '{}'),
  ('room a editor', array['room-a']),
  ('doc editor', array['library']),
  ('outsider', '{}');

-- Each target of a link, and the files or rooms one must edit to name it.
create temporary table link_targets (
  what text primary key,
  document_id uuid,
  data_room_id uuid,
  folder_id uuid,
  needs text[] not null
) on commit drop;
insert into link_targets
select 'the ' || label || ' file', document_id, null::uuid, null::uuid, array[label] from files
union all
select 'the room of ' || label, null, data_room_id, null, array[label]
from files where data_room_id is not null
union all
select format('the room of %s and the %s file', room.label, file.label),
  file.document_id, room.data_room_id, null, array[room.label, file.label]
from files as room cross join files as file
where room.data_room_id is not null
union all
select format('Room A and the %s folder', label), null,
  '92000000-0000-4000-8000-0000000000a0',
  overlay(link_id::text placing 'c' from 35 for 1)::uuid, array['room-a', label]
from files;
grant select on link_targets to authenticated;

select is(
  pg_temp.attempt(editable.who, format(
    $sql$insert into public.links (workspace_id, document_id, data_room_id, folder_id, created_by, name)
    select '92000000-0000-4000-8000-000000000010', document_id, data_room_id, folder_id, auth.uid(), 'New'
    from link_targets where what = %L$sql$, link_targets.what)),
  case when link_targets.needs <@ editable.labels then 'allowed' else 'refused' end,
  format('%s: a new link to %s', editable.who, link_targets.what)
)
from editable cross join link_targets
order by link_targets.what, editable.who;

-- Changing a link: Room A's link is changed by the person who edits Room A.
select is(
  pg_temp.attempt('room a editor', format(
    $sql$update public.links link
    set document_id = target.document_id, data_room_id = target.data_room_id,
      folder_id = target.folder_id
    from link_targets target
    where link.id = '92000000-0000-4000-8000-0000000000e2' and target.what = %L$sql$, what)),
  case when needs <@ array['room-a'] then 'allowed' else 'refused' end,
  format('room a editor: Room A''s link changed to %s', what)
)
from link_targets
order by what;

select is(
  pg_temp.attempt(who, $sql$
    update public.links set name = 'Renamed', can_download = true
    where id = '92000000-0000-4000-8000-0000000000e2'$sql$),
  case when 'room-a' = any(labels) then 'allowed' else 'no rows' end,
  who || ': settings of Room A''s link'
)
from editable;

select is(
  pg_temp.attempt('owner', $sql$
    insert into public.links (workspace_id, created_by, name)
    values ('92000000-0000-4000-8000-000000000010', auth.uid(), 'Nothing')$sql$),
  'refused',
  'a link names a document or a data room'
);
select is(
  pg_temp.attempt('owner', $sql$
    insert into public.links (workspace_id, folder_id, created_by, name)
    values ('92000000-0000-4000-8000-000000000010',
      '92000000-0000-4000-8000-0000000000cf', auth.uid(), 'Folder')$sql$),
  'refused',
  'a folder alone is not a link target'
);

-- A row of one workspace names nothing of another.
select is(pg_temp.attempt('outsider', statement), answer, 'another workspace''s owner: ' || what)
from (values
  ('a link to their own room', 'allowed', $sql$
    insert into public.links (workspace_id, data_room_id, created_by, name)
    values ('92000000-0000-4000-8000-000000000020',
      '92000000-0000-4000-8000-0000000000c0', auth.uid(), 'C')$sql$),
  ('a link to their own room, folder and watermark', 'allowed', $sql$
    insert into public.links (workspace_id, data_room_id, folder_id, watermark_id, created_by, name)
    values ('92000000-0000-4000-8000-000000000020', '92000000-0000-4000-8000-0000000000c0',
      '92000000-0000-4000-8000-0000000000cf', '92000000-0000-4000-8000-0000000000f9',
      auth.uid(), 'C')$sql$),
  ('a link to a file', 'refused', $sql$
    insert into public.links (workspace_id, document_id, created_by, name)
    values ('92000000-0000-4000-8000-000000000020',
      '92000000-0000-4000-8000-0000000000d1', auth.uid(), 'C')$sql$),
  ('a link to a room', 'refused', $sql$
    insert into public.links (workspace_id, data_room_id, created_by, name)
    values ('92000000-0000-4000-8000-000000000020',
      '92000000-0000-4000-8000-0000000000a0', auth.uid(), 'C')$sql$),
  ('a link to their own room and a file', 'refused', $sql$
    insert into public.links (workspace_id, data_room_id, document_id, created_by, name)
    values ('92000000-0000-4000-8000-000000000020', '92000000-0000-4000-8000-0000000000c0',
      '92000000-0000-4000-8000-0000000000d1', auth.uid(), 'C')$sql$),
  ('a link to their own room and a folder', 'refused', $sql$
    insert into public.links (workspace_id, data_room_id, folder_id, created_by, name)
    values ('92000000-0000-4000-8000-000000000020', '92000000-0000-4000-8000-0000000000c0',
      '92000000-0000-4000-8000-0000000000c2', auth.uid(), 'C')$sql$),
  ('a link with a watermark', 'refused', $sql$
    insert into public.links (workspace_id, data_room_id, watermark_id, created_by, name)
    values ('92000000-0000-4000-8000-000000000020', '92000000-0000-4000-8000-0000000000c0',
      '92000000-0000-4000-8000-0000000000f8', auth.uid(), 'C')$sql$),
  ('their link changed to a file', 'refused', $sql$
    update public.links set document_id = '92000000-0000-4000-8000-0000000000d1'
    where id = '92000000-0000-4000-8000-0000000000e9'$sql$),
  ('their link changed to a room', 'refused', $sql$
    update public.links set data_room_id = '92000000-0000-4000-8000-0000000000a0'
    where id = '92000000-0000-4000-8000-0000000000e9'$sql$),
  ('their link moved to a workspace', 'refused', $sql$
    update public.links set workspace_id = '92000000-0000-4000-8000-000000000010'
    where id = '92000000-0000-4000-8000-0000000000e9'$sql$),
  ('a file in their own room', 'allowed', $sql$
    insert into public.documents (workspace_id, created_by, title, file_type, storage_path, size_bytes, data_room_id)
    values ('92000000-0000-4000-8000-000000000020', auth.uid(), 'C', 'pdf',
      'workspaces/92000000-0000-4000-8000-000000000020/c.pdf', 1,
      '92000000-0000-4000-8000-0000000000c0')$sql$),
  ('a file in a room', 'refused', $sql$
    insert into public.documents (workspace_id, created_by, title, file_type, storage_path, size_bytes, data_room_id)
    values ('92000000-0000-4000-8000-000000000020', auth.uid(), 'C', 'pdf',
      'workspaces/92000000-0000-4000-8000-000000000020/c.pdf', 1,
      '92000000-0000-4000-8000-0000000000a0')$sql$),
  ('a folder in their own room', 'allowed', $sql$
    insert into public.folders (workspace_id, created_by, name, data_room_id)
    values ('92000000-0000-4000-8000-000000000020', auth.uid(), 'New',
      '92000000-0000-4000-8000-0000000000c0')$sql$),
  ('a folder in a room', 'refused', $sql$
    insert into public.folders (workspace_id, created_by, name, data_room_id)
    values ('92000000-0000-4000-8000-000000000020', auth.uid(), 'New',
      '92000000-0000-4000-8000-0000000000a0')$sql$),
  ('a file listed in their own room', 'refused', $sql$
    insert into public.data_room_documents (data_room_id, document_id)
    values ('92000000-0000-4000-8000-0000000000c0',
      '92000000-0000-4000-8000-0000000000d1')$sql$)
) as t (what, answer, statement);

-- A room lists files its editor may edit.
select is(
  pg_temp.attempt(who, format(
    $sql$insert into public.data_room_documents (data_room_id, document_id)
    values ('92000000-0000-4000-8000-0000000000a0', %L)$sql$, document_id)),
  case when array['room-a', label] <@ labels then 'allowed' else 'refused' end,
  format('%s: Room A lists the %s file', who, label)
)
from editable cross join files
order by label, who;

-- A kept version names a room its editor may edit.
select is(
  pg_temp.attempt('room a editor', format(
    $sql$update public.document_versions set source_scope_data_room_id = %L
    where document_id = '92000000-0000-4000-8000-0000000000d2'$sql$, data_room_id)),
  case label when 'room-a' then 'allowed' else 'refused' end,
  'room a editor: a version kept from the room of ' || label
)
from files where data_room_id is not null;

-- Access lists: written for a link of the same workspace only.
create temporary table access_lists (name text primary key, columns text, vals text) on commit drop;
insert into access_lists values
  ('link_allowed_emails', 'email', quote_literal('new@viewer.test')),
  ('link_blocked_emails', 'email', quote_literal('new@viewer.test')),
  ('link_allowed_groups', 'group_id', quote_literal('92000000-0000-4000-8000-0000000000f7')),
  ('link_blocked_groups', 'group_id', quote_literal('92000000-0000-4000-8000-0000000000f7')),
  ('link_alc_allowed_emails', 'email', quote_literal('new@viewer.test')),
  ('link_alc_allowed_groups', 'group_id', quote_literal('92000000-0000-4000-8000-0000000000f7')),
  ('link_alc_allowed_folders_emails', 'folder_id, email',
    '''92000000-0000-4000-8000-0000000000cf'', ''new@viewer.test'''),
  ('link_alc_allowed_folders_groups', 'folder_id, group_id',
    '''92000000-0000-4000-8000-0000000000cf'', ''92000000-0000-4000-8000-0000000000f7'''),
  ('link_alc_allowed_documents_emails', 'document_id, email',
    '''92000000-0000-4000-8000-0000000000d9'', ''new@viewer.test'''),
  ('link_alc_allowed_documents_groups', 'document_id, group_id',
    '''92000000-0000-4000-8000-0000000000d9'', ''92000000-0000-4000-8000-0000000000f7''');
insert into public.workspace_user_groups (id, workspace_id, name, created_by)
values (
  '92000000-0000-4000-8000-0000000000f7', '92000000-0000-4000-8000-000000000020',
  'Partners', '92000000-0000-4000-8000-000000000008'
);
insert into public.documents (
  id, workspace_id, created_by, title, file_type, storage_path, size_bytes, data_room_id
)
values (
  '92000000-0000-4000-8000-0000000000d9', '92000000-0000-4000-8000-000000000020',
  '92000000-0000-4000-8000-000000000008', 'room-c', 'pdf',
  'workspaces/92000000-0000-4000-8000-000000000020/room-c.pdf', 10,
  '92000000-0000-4000-8000-0000000000c0'
);

select is(
  pg_temp.attempt('outsider', format(
    'insert into public.%I (workspace_id, link_id, created_by, %s) values (%L, %L, auth.uid(), %s)',
    name, columns, '92000000-0000-4000-8000-000000000020', link_id, vals)),
  answer,
  format('%s: a rule for %s', name, what)
)
from access_lists cross join (values
  ('92000000-0000-4000-8000-0000000000e9', 'the workspace''s own link', 'allowed'),
  ('92000000-0000-4000-8000-0000000000e2', 'another workspace''s link', 'refused')
) as t (link_id, what, answer)
order by name, what;

-- Questions arrive under the workspace of their link.
select is(
  pg_temp.attempt('owner', format(
    $sql$insert into public.qas (workspace_id, link_id, resource_type, resource_id, question)
    values (%L, '92000000-0000-4000-8000-0000000000e1', 'document',
      '92000000-0000-4000-8000-0000000000d1', 'New')$sql$, ws)),
  answer,
  'a question ' || what
)
from (values
  ('92000000-0000-4000-8000-000000000010', 'under the link''s workspace', 'allowed'),
  ('92000000-0000-4000-8000-000000000020', 'under another workspace', 'refused')
) as t (ws, what, answer);

-- The public page opens a link's document when both belong together.
create temporary table public_links (id uuid primary key, what text, opens boolean) on commit drop;
insert into public_links values
  ('92000000-0000-4000-8000-0000000000b1', 'a link of the document''s workspace', true),
  ('92000000-0000-4000-8000-0000000000b2', 'a link that also names the document''s room', true),
  ('92000000-0000-4000-8000-0000000000b3', 'a link that also names another room', false),
  ('92000000-0000-4000-8000-0000000000b4', 'a link of another workspace', false),
  ('92000000-0000-4000-8000-0000000000b5', 'a link of another workspace and its room', false);
insert into public.links (id, workspace_id, document_id, data_room_id, created_by, name)
select t.id, t.ws, '92000000-0000-4000-8000-0000000000d3', t.room,
  '92000000-0000-4000-8000-000000000001', 'Public'
from (values
  ('92000000-0000-4000-8000-0000000000b1'::uuid, '92000000-0000-4000-8000-000000000010'::uuid, null::uuid),
  ('92000000-0000-4000-8000-0000000000b2', '92000000-0000-4000-8000-000000000010', '92000000-0000-4000-8000-0000000000b0'),
  ('92000000-0000-4000-8000-0000000000b3', '92000000-0000-4000-8000-000000000010', '92000000-0000-4000-8000-0000000000a0'),
  ('92000000-0000-4000-8000-0000000000b4', '92000000-0000-4000-8000-000000000020', null),
  ('92000000-0000-4000-8000-0000000000b5', '92000000-0000-4000-8000-000000000020', '92000000-0000-4000-8000-0000000000c0')
) as t (id, ws, room);

create function pg_temp.opens(p_link_id uuid)
returns text
language plpgsql
as $$
declare
  v_title text;
begin
  select title into v_title from public.resolve_public_link(
    '92000000-0000-4000-8000-0000000000d3', p_link_id, '', '', false);
  return v_title;
exception when raise_exception then
  return sqlerrm;
end;
$$;

select is(
  pg_temp.opens(id),
  case when opens then 'room-b' else 'NOT_FOUND' end,
  'resolve_public_link: ' || what
)
from public_links
order by id;
delete from public.links where id in (select id from public_links);

-- Analytics functions ----------------------------------------------------------

create temporary table analytics_calls (what text primary key, call text not null) on commit drop;
insert into analytics_calls values
  ('get_documents_metrics_v2', $sql$
    select document_id from public.get_documents_metrics_v2(
      '92000000-0000-4000-8000-000000000010', (select array_agg(document_id) from files)
    ) where total_views = 1 and unique_viewers = 1$sql$),
  ('get_documents_page_attention_v2', $sql$
    select document_id from public.get_documents_page_attention_v2(
      '92000000-0000-4000-8000-000000000010', (select array_agg(document_id) from files))$sql$),
  ('get_documents_viewer_insights_v2', $sql$
    select document_id from public.get_documents_viewer_insights_v2(
      '92000000-0000-4000-8000-000000000010', (select array_agg(document_id) from files))$sql$),
  ('get_documents_viewer_pages_v2', $sql$
    select document_id from public.get_documents_viewer_pages_v2(
      '92000000-0000-4000-8000-000000000010', (select array_agg(document_id) from files))$sql$),
  ('get_document_link_metrics_v2', $sql$
    select f.document_id from files f cross join lateral public.get_document_link_metrics_v2(
      '92000000-0000-4000-8000-000000000010', f.document_id, array[f.link_id]) m
    where m.total_views = 1$sql$),
  ('get_document_page_attention_v2', $sql$
    select f.document_id from files f cross join lateral public.get_document_page_attention_v2(
      '92000000-0000-4000-8000-000000000010', f.document_id, array[f.link_id]) m$sql$),
  ('get_document_viewer_insights_v2', $sql$
    select f.document_id from files f cross join lateral public.get_document_viewer_insights_v2(
      '92000000-0000-4000-8000-000000000010', f.document_id, array[f.link_id]) m$sql$),
  ('get_document_viewer_pages_v2', $sql$
    select f.document_id from files f cross join lateral public.get_document_viewer_pages_v2(
      '92000000-0000-4000-8000-000000000010', f.document_id, array[f.link_id]) m$sql$),
  ('get_resource_link_metrics_v2 (document)', $sql$
    select f.document_id from files f cross join lateral public.get_resource_link_metrics_v2(
      '92000000-0000-4000-8000-000000000010', 'document', f.document_id, array[f.link_id]) m
    where m.total_views = 1$sql$),
  ('get_link_country_views_v2', $sql$
    select f.document_id from files f cross join lateral public.get_link_country_views_v2(
      '92000000-0000-4000-8000-000000000010', array[f.link_id]) m$sql$),
  ('get_link_country_views', $sql$
    select f.document_id from files f cross join lateral public.get_link_country_views(
      '92000000-0000-4000-8000-000000000010', array[f.link_id]) m$sql$),
  ('get_workspace_most_active_documents_v2', $sql$
    select document_id from public.get_workspace_most_active_documents_v2(
      '92000000-0000-4000-8000-000000000010')$sql$);

select is(
  pg_temp.as_person(expected.who, format(
    'select string_agg(distinct files.label, '','' order by files.label)
     from (%s) as seen join files using (document_id)', analytics_calls.call)),
  expected.labels,
  format('%s: %s answers for files they may open', expected.who, analytics_calls.what)
)
from expected cross join analytics_calls
order by analytics_calls.what, expected.who;

select is(
  pg_temp.as_person(expected.who, $sql$
    select string_agg(distinct files.label, ',' order by files.label)
    from public.get_data_room_metrics_v2(
      '92000000-0000-4000-8000-000000000010',
      (select array_agg(data_room_id) from files where data_room_id is not null)
    ) as seen join files using (data_room_id)
    where seen.total_views = 1 and seen.unique_views = 1
  $sql$),
  array_to_string(array_remove(string_to_array(expected.labels, ','), 'library'), ','),
  expected.who || ': get_data_room_metrics_v2 answers for rooms they may open'
)
from expected;

select is(
  pg_temp.as_person(expected.who, $sql$
    select string_agg(distinct f.label, ',' order by f.label)
    from files f cross join lateral public.get_resource_link_metrics_v2(
      '92000000-0000-4000-8000-000000000010', 'data_room', f.data_room_id, array[f.link_id]) m
    where m.total_views = 1
  $sql$),
  array_to_string(array_remove(string_to_array(expected.labels, ','), 'library'), ','),
  expected.who || ': get_resource_link_metrics_v2 answers for rooms they may open'
)
from expected;

-- The dashboard's totals count the files the person may open, and always load.
select is(
  pg_temp.as_person(expected.who, $sql$
    select concat_ws(',', total_views, unique_viewers, total_downloads)
    from public.get_workspace_kpis_v2('92000000-0000-4000-8000-000000000010')
  $sql$),
  case
    when expected.who = 'outsider' then ''
    else format('%1$s,%1$s,0', coalesce(array_length(string_to_array(expected.labels, ','), 1), 0))
  end,
  expected.who || ': dashboard totals count the files they may open'
)
from expected;

select is(
  pg_temp.as_person(expected.who, $sql$
    select total_views::text
    from public.get_workspace_top_countries_v2('92000000-0000-4000-8000-000000000010')
  $sql$),
  coalesce(array_length(string_to_array(expected.labels, ','), 1)::text, ''),
  expected.who || ': country totals count the files they may open'
)
from expected;

-- After a file or a link is deleted --------------------------------------------

-- Views and feedback of a deleted room file stay with the room's link.
delete from public.documents where id = '92000000-0000-4000-8000-0000000000d2';
select is(
  pg_temp.as_person('room a', $sql$
    select concat_ws(',',
      (select count(*) from public.feedback where link_id is not null),
      (select total_views from public.get_data_room_metrics_v2(
        '92000000-0000-4000-8000-000000000010',
        array['92000000-0000-4000-8000-0000000000a0'::uuid])),
      (select total_views
       from public.get_workspace_kpis_v2('92000000-0000-4000-8000-000000000010')))
  $sql$),
  '1,1,1',
  'room a: what came through the room''s link stays after the file is deleted'
);
select is(
  pg_temp.as_person('library', $sql$
    select concat_ws(',',
      (select count(*) from public.feedback),
      (select total_views
       from public.get_workspace_kpis_v2('92000000-0000-4000-8000-000000000010')))
  $sql$),
  '1,1',
  'library: a deleted room file adds nothing'
);

-- Who has access to everything keeps the totals of deleted files and links.
delete from public.links where id = '92000000-0000-4000-8000-0000000000e2';
select is(
  pg_temp.as_person(who, $sql$
    select total_views::text
    from public.get_workspace_kpis_v2('92000000-0000-4000-8000-000000000010')
  $sql$),
  expected_total,
  who || ': workspace totals after a file and its link are deleted'
)
from (values ('owner', '3'), ('everything', '3'), ('room a', '0')) as t (who, expected_total);

-- Views and feedback belong to the workspace that recorded them. A later item
-- of another workspace never takes them over, even under the same id, and even
-- for a person who belongs to both workspaces.
create temporary table recorded (name text primary key) on commit drop;
insert into recorded values
  ('feedback'), ('qas'), ('nda_signatures'),
  ('analytics_v2_resources_daily'), ('analytics_v2_resource_viewers_daily'),
  ('analytics_v2_viewer_state'), ('analytics_v2_document_pages_daily'),
  ('analytics_v2_session_pages_daily'), ('analytics_v2_media_sections_daily'),
  ('analytics_v2_viewer_pages_daily'), ('analytics_v2_document_country_daily'),
  ('analytics_v2_link_country_daily');
delete from public.links where id = '92000000-0000-4000-8000-0000000000e3';
delete from public.documents where id = '92000000-0000-4000-8000-0000000000d3';
delete from public.data_rooms where id = '92000000-0000-4000-8000-0000000000b0';

select isnt(
  (select count(*) from public.analytics_v2_resource_viewers_daily
   where document_id in ('92000000-0000-4000-8000-0000000000d2', '92000000-0000-4000-8000-0000000000d3')),
  0::bigint,
  'viewer rows stay after their file is deleted'
);

insert into public.data_rooms (id, workspace_id, created_by, name)
values (
  '92000000-0000-4000-8000-0000000000b0', '92000000-0000-4000-8000-000000000020',
  '92000000-0000-4000-8000-000000000008', 'Same id'
);
insert into public.documents (
  id, workspace_id, created_by, title, file_type, storage_path, size_bytes
)
select
  id::uuid, '92000000-0000-4000-8000-000000000020', '92000000-0000-4000-8000-000000000008',
  'Same id ' || id, 'pdf', 'workspaces/92000000-0000-4000-8000-000000000020/' || id || '.pdf', 10
from (values
  ('92000000-0000-4000-8000-0000000000d2'), ('92000000-0000-4000-8000-0000000000d3')
) as t (id);
insert into public.links (id, workspace_id, data_room_id, created_by, name)
select
  id::uuid, '92000000-0000-4000-8000-000000000020', '92000000-0000-4000-8000-0000000000c0',
  '92000000-0000-4000-8000-000000000008', 'same id'
from (values
  ('92000000-0000-4000-8000-0000000000e2'), ('92000000-0000-4000-8000-0000000000e3')
) as t (id);

select is(
  pg_temp.as_person('outsider', format(
    'select count(*)::text from public.%I where workspace_id = %L',
    name, '92000000-0000-4000-8000-000000000010'
  )),
  '0',
  'outsider: an item with a reused id shows nothing of another workspace in ' || name
)
from recorded;

insert into public.workspace_members (
  workspace_id, user_id, documents_access, data_rooms_access_all
)
values (
  '92000000-0000-4000-8000-000000000010', '92000000-0000-4000-8000-000000000008', 'none', 'none'
);
select is(
  pg_temp.as_person('outsider', format(
    'select count(*)::text from public.%I where workspace_id = %L',
    name, '92000000-0000-4000-8000-000000000010'
  )),
  '0',
  'member of both, without access: a reused id shows nothing of the first workspace in ' || name
)
from recorded;

-- A workspace whose plan has ended ----------------------------------------------

update public.workspace_subscriptions
set trial_ends_at = now() - interval '1 hour'
where workspace_id = '92000000-0000-4000-8000-000000000010';

select is(
  pg_temp.as_person(who, 'select count(*)::text from public.nda_signatures'),
  expected_count,
  who || ': NDA signatures after the plan ended'
)
-- Three were signed; Room B's went with the room.
from (values ('owner', '2'), ('everything', '0'), ('library', '0')) as t (who, expected_count);

select is(
  pg_temp.as_person(who, $sql$
    select (select count(*) from public.documents) || ',' ||
      (select count(*) from public.document_versions)
  $sql$),
  '0,0',
  who || ': versions close together with their documents when the plan ended'
)
from (values ('owner'), ('everything')) as t (who);

-- The server's own reads ---------------------------------------------------------

select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
select is(
  (select total_views
   from public.get_workspace_kpis_v2('92000000-0000-4000-8000-000000000010'))::text
  || ',' ||
  (select count(*) from public.get_documents_metrics_v2(
    '92000000-0000-4000-8000-000000000010',
    array['92000000-0000-4000-8000-0000000000d1'::uuid,
          '92000000-0000-4000-8000-0000000000d3'::uuid]) where total_views = 1)::text,
  '3,2',
  'the service role reads every file''s analytics'
);
reset role;

select * from finish();
rollback;
