begin;

select no_plan();

-- One person who opens four files of a room is one viewer of the room, and
-- visits are read by day, person, file and page. Everything rolls back.

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, email_change, email_change_token_new, recovery_token
)
values (
  '00000000-0000-0000-0000-000000000000', '90000000-0000-4000-8000-000000000001',
  'authenticated', 'authenticated', 'visits-owner@example.test', '', now(),
  '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(), now(), '', '', '', ''
);
insert into public.workspaces (id, name, created_by)
values ('90000000-0000-4000-8000-0000000000a1', 'Visits', '90000000-0000-4000-8000-000000000001');
insert into public.workspace_subscriptions (workspace_id, plan_id, billing_interval, status)
values ('90000000-0000-4000-8000-0000000000a1', 'plus', 'month', 'active')
on conflict (workspace_id) do update set plan_id = 'plus', status = 'active';
insert into public.data_rooms (id, workspace_id, name, created_by) values
  ('90000000-0000-4000-8000-0000000000b1', '90000000-0000-4000-8000-0000000000a1', 'Room', '90000000-0000-4000-8000-000000000001'),
  ('90000000-0000-4000-8000-0000000000b2', '90000000-0000-4000-8000-0000000000a1', 'Quiet room', '90000000-0000-4000-8000-000000000001');
insert into public.links (id, workspace_id, data_room_id, created_by) values
  ('90000000-0000-4000-8000-0000000000e1', '90000000-0000-4000-8000-0000000000a1', '90000000-0000-4000-8000-0000000000b1', '90000000-0000-4000-8000-000000000001');
insert into public.documents (id, workspace_id, data_room_id, title, file_type, size_bytes, storage_path, created_by)
select ('90000000-0000-4000-8000-0000000000d' || n)::uuid, '90000000-0000-4000-8000-0000000000a1', '90000000-0000-4000-8000-0000000000b1', 'File ' || n || '.pdf', 'pdf', 1, 'v/' || n, '90000000-0000-4000-8000-000000000001'
from generate_series(1, 4) n;

-- Ana opens all four files on day 1 and file 1 again on day 3. An anonymous
-- reader opens two files: another key for each file, one for the room.
insert into public.analytics_v2_resource_viewers_daily (workspace_id, resource_type, resource_id, link_id, document_id, content_path, day, viewer_key, viewer_email, view_count, total_time_ms)
select '90000000-0000-4000-8000-0000000000a1', 'document', v.doc, '90000000-0000-4000-8000-0000000000e1', v.doc, 'v', v.day, v.viewer_key, v.email, 1, v.ms
from (
  select ('90000000-0000-4000-8000-0000000000d' || n)::uuid as doc, date '2026-12-01' as day, 'email:ana' as viewer_key, ' Ana@Example.test ' as email, 1000 * n as ms from generate_series(1, 4) n
  union all select '90000000-0000-4000-8000-0000000000d1', date '2026-12-03', 'email:ana', 'ana@example.test', 7000
  union all select '90000000-0000-4000-8000-0000000000d1', date '2026-12-01', 'anon:file-1', null, 500
  union all select '90000000-0000-4000-8000-0000000000d2', date '2026-12-01', 'anon:file-2', null, 500
) v;
insert into public.analytics_v2_resource_viewers_daily (workspace_id, resource_type, resource_id, link_id, content_path, day, viewer_key, viewer_email, view_count)
values
  ('90000000-0000-4000-8000-0000000000a1', 'data_room', '90000000-0000-4000-8000-0000000000b1', '90000000-0000-4000-8000-0000000000e1', 'r', date '2026-12-01', 'email:ana', 'ana@example.test', 4),
  ('90000000-0000-4000-8000-0000000000a1', 'data_room', '90000000-0000-4000-8000-0000000000b1', '90000000-0000-4000-8000-0000000000e1', 'r', date '2026-12-03', 'email:ana', 'ana@example.test', 1),
  ('90000000-0000-4000-8000-0000000000a1', 'data_room', '90000000-0000-4000-8000-0000000000b1', '90000000-0000-4000-8000-0000000000e1', 'r', date '2026-12-01', 'anon:room', null, 2);
insert into public.analytics_v2_viewer_pages_daily (workspace_id, document_id, link_id, content_path, day, viewer_key, viewer_email, page_number, view_count, total_time_ms)
values
  ('90000000-0000-4000-8000-0000000000a1', '90000000-0000-4000-8000-0000000000d1', '90000000-0000-4000-8000-0000000000e1', 'v', date '2026-12-03', 'email:ana', 'ana@example.test', 3, 1, 5000),
  ('90000000-0000-4000-8000-0000000000a1', '90000000-0000-4000-8000-0000000000d1', '90000000-0000-4000-8000-0000000000e1', 'v', date '2026-12-03', 'email:ana', 'ana@example.test', 1, 2, 2000);

set local role authenticated;
set local request.jwt.claims = '{"sub":"90000000-0000-4000-8000-000000000001","role":"authenticated"}';
select results_eq(
  $$ select data_room_id, unique_views from public.get_data_room_metrics_v2('90000000-0000-4000-8000-0000000000a1', array['90000000-0000-4000-8000-0000000000b1', '90000000-0000-4000-8000-0000000000b2']::uuid[]) order by data_room_id $$,
  $$ values ('90000000-0000-4000-8000-0000000000b1'::uuid, 2::bigint), ('90000000-0000-4000-8000-0000000000b2'::uuid, 0::bigint) $$,
  'one person who opened four files and one anonymous reader are two viewers of the room');
select is((select unique_views from public.get_data_room_metrics_v2('90000000-0000-4000-8000-0000000000a1', array['90000000-0000-4000-8000-0000000000b1']::uuid[], timestamptz '2026-12-02 00:00Z', timestamptz '2026-12-04 00:00Z')), 1::bigint, 'and one in a period where only she came');
reset role;

create temporary table visits on commit drop as
select * from public.get_visits_by_day('90000000-0000-4000-8000-0000000000a1', null, '90000000-0000-4000-8000-0000000000b1', null, null, date '2026-12-01', date '2026-12-31');
select is((select count(*)::int from visits), 5, 'five visits: four files on one day, one two days later');
select is((select string_agg(distinct viewer_email, ',') from visits), 'ana@example.test', 'one person, however the email was written; nobody without one');
select is((select total_time_ms from visits where visit_day = '2026-12-03'), 7000::bigint, 'with the time of the day');
select is((select pages from visits where visit_day = '2026-12-03'), '[{"views": 2, "timeMs": 2000, "pageNumber": 1}, {"views": 1, "timeMs": 5000, "pageNumber": 3}]'::jsonb, 'and of each page, in order');
select is(
  (select count(*)::int from (
    select f.visit_day, f.document_id from public.get_visits_by_day('90000000-0000-4000-8000-0000000000a1', null, '90000000-0000-4000-8000-0000000000b1', null, null, date '2026-12-01', date '2026-12-31', p_limit => 2) f
    union
    select r.visit_day, r.document_id from (select * from visits order by visit_day, viewer_email, document_id offset 1 limit 1) c
      cross join lateral public.get_visits_by_day('90000000-0000-4000-8000-0000000000a1', null, '90000000-0000-4000-8000-0000000000b1', null, null, date '2026-12-01', date '2026-12-31', c.visit_day, c.viewer_email, c.document_id, 500) r) pages),
  5, 'pages follow each other without a gap');
select results_eq(
  $$ select hidden_visitors, recorded_days from public.get_visits_summary('90000000-0000-4000-8000-0000000000a1', null, '90000000-0000-4000-8000-0000000000b1', null, null, true, date '2026-12-01', date '2026-12-31') $$,
  $$ values (1::bigint, array[date '2026-12-01', date '2026-12-03']) $$,
  'the anonymous reader is a number, once, and days without data are missing from the days');
select is((select hidden_visitors from public.get_visits_summary('90000000-0000-4000-8000-0000000000a1', null, '90000000-0000-4000-8000-0000000000b1', null, null, false, date '2026-12-01', date '2026-12-31')), 2::bigint, 'everybody is hidden where the screen shows no emails');
select is((select count(*)::int from public.get_visits_by_day('90000000-0000-4000-8000-0000000000a1', '90000000-0000-4000-8000-0000000000d1', null, null, null, date '2026-12-01', date '2026-12-31')), 0, 'a file without its links gives nothing');
select ok(not has_function_privilege('authenticated', 'public.get_visits_by_day(uuid, uuid, uuid, uuid[], text[], date, date, date, text, uuid, integer)', 'execute'), 'a signed-in person cannot read visits past the check');

select * from finish();
rollback;
