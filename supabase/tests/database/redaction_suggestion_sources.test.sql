begin;

select no_plan();

-- Suggestions made by AI, the pages that were not checked, and the edit right
-- in the step that saves a redacted file. Everything rolls back.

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
  ('8e000000-0000-4000-8000-000000000001'::uuid, 'suggest-owner@example.test'),
  ('8e000000-0000-4000-8000-000000000002'::uuid, 'suggest-editor@example.test')
) as person (id, email);
insert into public.workspaces (id, name, created_by)
values ('8e000000-0000-4000-8000-0000000000a1', 'Suggest', '8e000000-0000-4000-8000-000000000001');
insert into public.workspace_subscriptions (workspace_id, plan_id, billing_interval, status)
values ('8e000000-0000-4000-8000-0000000000a1', 'plus', 'month', 'active')
on conflict (workspace_id) do update set plan_id = 'plus', status = 'active';
insert into public.workspace_members (workspace_id, user_id, documents_access, data_rooms_access_all)
values ('8e000000-0000-4000-8000-0000000000a1', '8e000000-0000-4000-8000-000000000002', 'editor', 'none');
insert into public.documents (id, workspace_id, title, file_type, size_bytes, storage_path, created_by, num_pages)
values ('8e000000-0000-4000-8000-0000000000d1', '8e000000-0000-4000-8000-0000000000a1', 'Offer.pdf', 'pdf', 10, 'workspaces/s/offer.pdf', '8e000000-0000-4000-8000-000000000001', 3);

create function pg_temp.store(suggestions jsonb, unchecked integer[] default '{}', pages integer default 3, source text default 'ai', request_key text default null, file text default 'workspaces/s/offer.pdf')
returns jsonb language sql as $$
  select public.store_redaction_suggestions(
    '8e000000-0000-4000-8000-000000000002', '{"type":"member","userId":"8e000000-0000-4000-8000-000000000002"}', 'member:8e000000-0000-4000-8000-000000000002',
    '8e000000-0000-4000-8000-0000000000a1', '8e000000-0000-4000-8000-0000000000d1',
    public.document_version_ref('8e000000-0000-4000-8000-0000000000a1', '8e000000-0000-4000-8000-0000000000d1', file),
    source, request_key, suggestions, unchecked, pages);
$$;
create function pg_temp.area(page integer) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object('pageIndex', page, 'region', '{"left":10,"top":10,"width":20,"height":3}'::jsonb, 'label', 'Account number'));
$$;
create function pg_temp.sets() returns integer language sql as $$ select count(*)::int from public.redaction_suggestion_sets where workspace_id = '8e000000-0000-4000-8000-0000000000a1' $$;

-- Storing ---------------------------------------------------------------------------------

select is(pg_temp.store(pg_temp.area(3))->>'code', 'PAGE_OUT_OF_RANGE', 'page 4 of 3 is refused at once');
select is(pg_temp.store(pg_temp.area(0), array[3])->>'code', 'PAGE_OUT_OF_RANGE', 'and an unchecked page past the end');
select is(pg_temp.store(pg_temp.area(0), pages => null)->>'code', 'PAGE_COUNT_UNKNOWN', 'an unknown number of pages is refused');
select is(pg_temp.store('[]')->>'code', 'INVALID_INPUT', 'nothing found and nothing unchecked is no result');
select is(pg_temp.store(pg_temp.area(0), source => 'guess')->>'code', 'INVALID_INPUT', 'an unknown source is refused');
select is(pg_temp.store(pg_temp.area(0), file => 'workspaces/s/older.pdf')->>'code', 'VERSION_CHANGED', 'an older version is refused');
select is(pg_temp.sets(), 0, 'none of them stored anything');

create temporary table stored on commit drop as select pg_temp.store(pg_temp.area(2), array[1, 1], request_key => 'one') as answer;
select is((select answer->'set'->>'source' from stored), 'ai', 'a set says that AI made it');
select is((select answer->'set'->'uncheckedPages' from stored), '[1]'::jsonb, 'and which pages were not checked, each once');
select is((select (answer->'set'->>'pageCount')::int from stored), 3, 'and how many pages there are');
select is(pg_temp.store(pg_temp.area(2), array[1], request_key => 'one')->>'replayed', 'true', 'the same request again gives the same set');
select is(pg_temp.store(pg_temp.area(1), array[1], request_key => 'one')->>'code', 'REQUEST_KEY_REUSED', 'its key fits no other request');
select is(pg_temp.store('[]', array[0, 1, 2])->>'ok', 'true', 'a document with scans only is stored as not checked');
select is(pg_temp.sets(), 2, 'two sets are stored');

-- Saving the redacted file ------------------------------------------------------------------

create function pg_temp.save(expected text, target text, who uuid default '8e000000-0000-4000-8000-000000000002', seen_title text default null)
returns jsonb language sql as $$
  select public.replace_document_file_as_editor(who, '8e000000-0000-4000-8000-0000000000a1', '8e000000-0000-4000-8000-0000000000d1',
    expected, seen_title, null, 'pdf', target, null, 'completed', 20, 3);
$$;
select is(pg_temp.save('workspaces/s/older.pdf', 'workspaces/s/r1.pdf')->>'code', 'VERSION_CHANGED', 'a file that was replaced meanwhile is not overwritten');
select is(pg_temp.save('workspaces/s/offer.pdf', 'workspaces/s/r1.pdf', seen_title => 'Old.pdf')->>'code', 'VERSION_CHANGED', 'nor one that was renamed when the name counts');
update public.workspace_members set documents_access = 'viewer' where user_id = '8e000000-0000-4000-8000-000000000002';
select is(pg_temp.save('workspaces/s/offer.pdf', 'workspaces/s/r1.pdf')->>'code', 'FORBIDDEN', 'an editor who lost the right saves nothing');
select is(pg_temp.store(pg_temp.area(0))->>'code', 'FORBIDDEN', 'and stores no suggestions');
delete from public.workspace_members where user_id = '8e000000-0000-4000-8000-000000000002';
select is(pg_temp.save('workspaces/s/offer.pdf', 'workspaces/s/r1.pdf')->>'ok', 'false', 'neither does somebody who was removed');
select is((select storage_path from public.documents where id = '8e000000-0000-4000-8000-0000000000d1'), 'workspaces/s/offer.pdf', 'the file is the one before');
insert into public.workspace_members (workspace_id, user_id, documents_access, data_rooms_access_all)
values ('8e000000-0000-4000-8000-0000000000a1', '8e000000-0000-4000-8000-000000000002', 'editor', 'none');
select is(pg_temp.save('workspaces/s/offer.pdf', 'workspaces/s/r1.pdf')->'document'->>'title', 'Offer.pdf', 'an editor saves, and the name stays');
select is(pg_temp.save('workspaces/s/offer.pdf', 'workspaces/s/r2.pdf')->>'code', 'VERSION_CHANGED', 'the second of two saves is refused');

select ok(not has_function_privilege('authenticated', 'public.store_redaction_suggestions(uuid, jsonb, text, uuid, uuid, text, text, text, jsonb, integer[], integer)', 'execute'), 'only the server stores suggestions');
select ok(not has_function_privilege('authenticated', 'public.replace_document_file_as_editor(uuid, uuid, uuid, text, text, text, text, text, text, text, bigint, integer)', 'execute'), 'only the server saves for an editor');

select * from finish();
rollback;
