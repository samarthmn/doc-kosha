begin;

select no_plan();

-- Deleting a workspace, or the account that owns it, works at the first try
-- with everything a real workspace holds, and leaves one clean-up job for the
-- files. When it fails, every row is still there and no job exists.
-- Everything rolls back.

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
  ('8a000000-0000-4000-8000-000000000001'::uuid, 'deletion-owner@example.test'),
  ('8a000000-0000-4000-8000-000000000002'::uuid, 'deletion-member@example.test')
) as person (id, email);

create function pg_temp.fill(ws uuid, n text) returns void language plpgsql as $$
declare
  owner_id constant uuid := '8a000000-0000-4000-8000-000000000001';
  member_id constant uuid := '8a000000-0000-4000-8000-000000000002';
  room uuid; folder uuid; doc uuid; library_doc uuid; template uuid; link uuid;
begin
  insert into public.workspaces (id, name, created_by) values (ws, 'Deletion ' || n, owner_id);
  insert into public.workspace_subscriptions (workspace_id, plan_id, billing_interval, status)
  values (ws, 'plus', 'month', 'active')
  on conflict (workspace_id) do update set plan_id = 'plus', status = 'active';
  insert into public.data_rooms (workspace_id, name, created_by)
  values (ws, 'Room', owner_id) returning id into room;
  insert into public.folders (workspace_id, data_room_id, name, created_by)
  values (ws, room, 'Leases', owner_id) returning id into folder;
  insert into public.documents (workspace_id, data_room_id, folder_id, title, file_type, size_bytes, storage_path, created_by)
  values (ws, room, folder, 'Lease.pdf', 'pdf', 10, 'workspaces/' || ws || '/lease.pdf', owner_id) returning id into doc;
  insert into public.documents (workspace_id, title, file_type, size_bytes, storage_path, created_by)
  values (ws, 'Library.pdf', 'pdf', 10, 'workspaces/' || ws || '/library.pdf', owner_id) returning id into library_doc;
  insert into public.nda_templates (workspace_id, name, body_html, created_by)
  values (ws, 'Agreement', '<p>Text</p>', owner_id) returning id into template;
  insert into public.links (workspace_id, data_room_id, created_by, nda_gate, nda_template_id)
  values (ws, room, owner_id, true, template) returning id into link;
  insert into public.links (workspace_id, document_id, created_by) values (ws, library_doc, owner_id);
  insert into public.link_allowed_emails (workspace_id, link_id, email) values (ws, link, 'guest@example.test');
  insert into public.workspace_members (workspace_id, user_id, documents_access, data_rooms_access_all)
  values (ws, member_id, 'none', 'none');
  insert into public.data_room_members (workspace_id, data_room_id, user_id, access_level, created_by)
  values (ws, room, member_id, 'editor', owner_id);
  -- A file deletion that stopped half-way.
  insert into public.document_deletion_claims (workspace_id, initiated_by, explicit_document_ids, document_ids, status)
  values (ws, owner_id, array[library_doc], array[library_doc], 'active');
end;
$$;

create function pg_temp.rows_left(ws uuid) returns bigint language sql as $$
  select (select count(*) from public.workspaces where id = ws)
    + (select count(*) from public.data_rooms where workspace_id = ws)
    + (select count(*) from public.folders where workspace_id = ws)
    + (select count(*) from public.documents where workspace_id = ws)
    + (select count(*) from public.links where workspace_id = ws)
    + (select count(*) from public.nda_templates where workspace_id = ws)
    + (select count(*) from public.workspace_members where workspace_id = ws)
    + (select count(*) from public.data_room_members where workspace_id = ws)
    + (select count(*) from public.document_deletion_claims where workspace_id = ws)
    + (select count(*) from public.workspace_subscriptions where workspace_id = ws)
    + (select count(*) from public.audit_events where workspace_id = ws);
$$;
create function pg_temp.jobs_of(ws uuid) returns bigint language sql as $$
  select count(*) from public.background_jobs
  where type = 'workspace.cleanup' and payload = jsonb_build_object('workspaceId', ws);
$$;

select pg_temp.fill('8a000000-0000-4000-8000-0000000000a1', 'one');
select pg_temp.fill('8a000000-0000-4000-8000-0000000000a2', 'two');
select pg_temp.fill('8a000000-0000-4000-8000-0000000000a3', 'three');
create temporary table before_a1 on commit drop as
select pg_temp.rows_left('8a000000-0000-4000-8000-0000000000a1') as n;
create temporary table before_a2 on commit drop as
select pg_temp.rows_left('8a000000-0000-4000-8000-0000000000a2') as n;

-- Only the owner ------------------------------------------------------------------

select throws_ok(
  $$ select public.delete_workspace_with_cleanup('8a000000-0000-4000-8000-0000000000a1', '8a000000-0000-4000-8000-000000000002') $$,
  '42501', null, 'a member cannot delete the workspace'
);
select throws_ok(
  $$ select public.delete_workspace_with_cleanup('8a000000-0000-4000-8000-0000000000a1', null) $$,
  '22023', null, 'a deletion without a person is refused'
);

-- A step that fails ---------------------------------------------------------------

create function pg_temp.refuse() returns trigger language plpgsql as $$
begin
  raise exception 'this step fails' using errcode = 'XX001';
end;
$$;
create trigger refuse_deletion before delete on public.nda_templates
for each row execute function pg_temp.refuse();
select throws_ok(
  $$ select public.delete_workspace_with_cleanup('8a000000-0000-4000-8000-0000000000a1', '8a000000-0000-4000-8000-000000000001') $$,
  'XX001', null, 'a database step that fails refuses the deletion'
);
drop trigger refuse_deletion on public.nda_templates;
select is(pg_temp.rows_left('8a000000-0000-4000-8000-0000000000a1'), (select n from before_a1), 'and every row is still there');
select is(pg_temp.jobs_of('8a000000-0000-4000-8000-0000000000a1'), 0::bigint, 'and no job removes the files');

-- At the first try ------------------------------------------------------------------

create temporary table asked on commit drop as
select public.delete_workspace_with_cleanup(
  '8a000000-0000-4000-8000-0000000000a1', '8a000000-0000-4000-8000-000000000001') as job_id;
select is(pg_temp.rows_left('8a000000-0000-4000-8000-0000000000a1'), 0::bigint, 'a filled workspace with an unfinished file deletion and an agreement on a link goes at the first try');
select is(pg_temp.jobs_of('8a000000-0000-4000-8000-0000000000a1'), 1::bigint, 'one clean-up job is left');
select results_eq(
  $$ select j.workspace_id is null, j.status, j.actor from public.background_jobs j join asked on asked.job_id = j.id $$,
  $$ values (true, 'queued', '{"type":"member","userId":"8a000000-0000-4000-8000-000000000001"}'::jsonb) $$,
  'it belongs to no workspace and names the owner'
);
select is(
  public.delete_workspace_with_cleanup('8a000000-0000-4000-8000-0000000000a1', '8a000000-0000-4000-8000-000000000001'),
  (select job_id from asked), 'asking again gives the same job'
);
select is(pg_temp.rows_left('8a000000-0000-4000-8000-0000000000a2'), (select n from before_a2), 'another workspace keeps everything');

-- The clean-up's claim ----------------------------------------------------------------

select is((public.claim_workspace_cleanup_job(60000, (select job_id from asked))) ->> 'status', 'running', 'the clean-up is claimed');
select is(public.claim_workspace_cleanup_job(60000, (select job_id from asked)), null, 'not twice at the same time');
update public.background_jobs set lease_until = now() - interval '1 second' where id = (select job_id from asked);
select is((public.claim_workspace_cleanup_job(60000, (select job_id from asked))) ->> 'attempts', '2', 'a clean-up whose server stopped is taken over');
update public.background_jobs set status = 'dead', lease_token = null, lease_until = null, attempts = 50, finished_at = now() - interval '59 minutes' where id = (select job_id from asked);
select is(public.claim_workspace_cleanup_job(60000, (select job_id from asked)), null, 'one that gave up rests for an hour');
update public.background_jobs set finished_at = now() - interval '61 minutes' where id = (select job_id from asked);
select is((public.claim_workspace_cleanup_job(60000, (select job_id from asked))) ->> 'attempts', '1', 'and then starts again');
update public.background_jobs set status = 'succeeded', lease_token = null, lease_until = null where id = (select job_id from asked);
select is(public.claim_workspace_cleanup_job(60000, (select job_id from asked)), null, 'nothing is left to do');
select is(pg_temp.jobs_of('8a000000-0000-4000-8000-0000000000a1'), 0::bigint, 'and a finished clean-up leaves no row that names the workspace');

-- An account --------------------------------------------------------------------------

select lives_ok($$ select public.delete_workspace_cascade('8a000000-0000-4000-8000-0000000000a2') $$, 'the function of the release before still deletes a workspace');
select is(pg_temp.jobs_of('8a000000-0000-4000-8000-0000000000a2'), 1::bigint, 'and leaves the job as well');
select public.delete_workspace_with_cleanup('8a000000-0000-4000-8000-0000000000a3', '8a000000-0000-4000-8000-000000000001');
select lives_ok($$ delete from auth.users where id = '8a000000-0000-4000-8000-000000000001' $$, 'an account that owned a filled data room can go once its workspaces are gone');

select ok(not has_function_privilege('authenticated', 'public.delete_workspace_with_cleanup(uuid, uuid)', 'execute'), 'a signed-in person cannot call it');
select ok(not has_function_privilege('authenticated', 'public.claim_workspace_cleanup_job(integer, uuid)', 'execute'), 'nor claim a clean-up');

select * from finish();
rollback;
