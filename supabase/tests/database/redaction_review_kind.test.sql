begin;

select no_plan();

-- review_redaction_suggestion_kind: all suggestions of one kind in one set,
-- with the checks of a single one. Everything rolls back.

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
  ('8f000000-0000-4000-8000-000000000001'::uuid, 'kind-owner@example.test'),
  ('8f000000-0000-4000-8000-000000000002'::uuid, 'kind-editor@example.test'),
  ('8f000000-0000-4000-8000-000000000003'::uuid, 'kind-viewer@example.test'),
  ('8f000000-0000-4000-8000-000000000004'::uuid, 'kind-stranger@example.test')
) as person (id, email);
insert into public.workspaces (id, name, created_by) values
  ('8f000000-0000-4000-8000-0000000000a1', 'Kinds', '8f000000-0000-4000-8000-000000000001'),
  ('8f000000-0000-4000-8000-0000000000a2', 'Others', '8f000000-0000-4000-8000-000000000004');
insert into public.workspace_subscriptions (workspace_id, plan_id, billing_interval, status)
values ('8f000000-0000-4000-8000-0000000000a1', 'plus', 'month', 'active')
on conflict (workspace_id) do update set plan_id = 'plus', status = 'active';
insert into public.workspace_members (workspace_id, user_id, documents_access, data_rooms_access_all) values
  ('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-000000000002', 'editor', 'none'),
  ('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-000000000003', 'viewer', 'none');
insert into public.documents (id, workspace_id, title, file_type, size_bytes, storage_path, created_by, num_pages)
values ('8f000000-0000-4000-8000-0000000000d1', '8f000000-0000-4000-8000-0000000000a1', 'Offer.pdf', 'pdf', 10, 'workspaces/k/offer.pdf', '8f000000-0000-4000-8000-000000000001', 3);

create function pg_temp.store(request_key text) returns uuid language sql as $$
  select (public.store_redaction_suggestions(
    '8f000000-0000-4000-8000-000000000002', '{"type":"member","userId":"8f000000-0000-4000-8000-000000000002"}', 'member:8f000000-0000-4000-8000-000000000002',
    '8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000d1',
    public.document_version_ref('8f000000-0000-4000-8000-0000000000a1', '8f000000-0000-4000-8000-0000000000d1', 'workspaces/k/offer.pdf'),
    'ai', request_key,
    (select jsonb_agg(jsonb_build_object('pageIndex', part.page, 'region', jsonb_build_object('left', 10, 'top', 10 + 10 * part.page, 'width', 20, 'height', 3), 'label', part.label))
       from (values (0, 'Account number'), (1, 'Account number'), (1, 'Name'), (2, 'Email')) as part (page, label)),
    '{}'::integer[], 3)->'set'->>'id')::uuid;
$$;
create temporary table sets on commit drop as select pg_temp.store('first') as mine, pg_temp.store('second') as other;
create function pg_temp.review(label text, state text, who text default '2', workspace text default 'a1') returns jsonb language sql as $$
  select public.review_redaction_suggestion_kind(('8f000000-0000-4000-8000-00000000000' || who)::uuid, ('8f000000-0000-4000-8000-0000000000' || workspace)::uuid, (select mine from sets), label, state);
$$;
create function pg_temp.states(which uuid) returns text language sql as $$
  select string_agg(suggestion.label || '=' || suggestion.state, ', ' order by suggestion.ordinal) from public.redaction_suggestions suggestion where suggestion.set_id = which;
$$;

select is((select public.redaction_suggestion_set_json(mine)->>'requestKey' from sets), 'first', 'a set names its request key');
select is(pg_temp.review('Account number', 'approved')->>'ok', 'true', 'an editor approves one kind');
select is(pg_temp.states((select mine from sets)), 'Account number=approved, Account number=approved, Name=pending, Email=pending', 'only that kind');
select is(pg_temp.states((select other from sets)), 'Account number=pending, Account number=pending, Name=pending, Email=pending', 'and only in that set');

select is(pg_temp.review('Name', 'approved', '3')->>'code', 'FORBIDDEN', 'a viewer cannot');
select is(pg_temp.review('Name', 'approved', '4')->>'code', 'NOT_FOUND', 'a stranger learns nothing');
select is(pg_temp.review('Name', 'approved', '4', 'a2')->>'code', 'NOT_FOUND', 'also not with a workspace of their own');
select is(pg_temp.review('Phone', 'approved')->>'code', 'NOT_FOUND', 'a kind the set does not have');
select is(pg_temp.review('Name', 'applied')->>'code', 'INVALID_INPUT', 'an unknown state');
select is(pg_temp.review('Name', 'rejected')->>'ok', 'true', 'a kind is rejected');
select is(pg_temp.review('Account number', 'pending')->>'ok', 'true', 'and one is set back');
select is(pg_temp.states((select mine from sets)), 'Account number=pending, Account number=pending, Name=rejected, Email=pending', 'as asked');
select is((select count(*)::int from public.redaction_suggestions suggestion where suggestion.set_id = (select mine from sets) and suggestion.state = 'pending' and suggestion.reviewed_by is not null), 0, 'one that was set back has no reviewer');

update public.redaction_suggestion_sets set apply_token = gen_random_uuid(), apply_started_at = now() where id = (select mine from sets);
select is(pg_temp.review('Name', 'approved')->>'code', 'SET_BUSY', 'not while the set is applied');
update public.redaction_suggestion_sets set apply_token = null, apply_started_at = null, applied_at = now() where id = (select mine from sets);
select is(pg_temp.review('Name', 'approved')->>'code', 'SET_APPLIED', 'and not afterwards');
update public.redaction_suggestion_sets set applied_at = null where id = (select mine from sets);
update public.documents set storage_path = 'workspaces/k/newer.pdf' where id = '8f000000-0000-4000-8000-0000000000d1';
select is(pg_temp.review('Name', 'approved')->>'code', 'VERSION_CHANGED', 'nor for an older version of the file');
select is(pg_temp.states((select mine from sets)), 'Account number=pending, Account number=pending, Name=rejected, Email=pending', 'none of the refused ones changed anything');

select ok(not has_function_privilege(caller, 'public.review_redaction_suggestion_kind(uuid, uuid, uuid, text, text)', 'execute'), caller || ' cannot call it')
from unnest(array['anon', 'authenticated']) as caller;

select * from finish();
rollback;
