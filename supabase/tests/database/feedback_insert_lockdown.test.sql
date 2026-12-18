begin;

select plan(19);

-- An owner, a teammate (member) and an outsider; one workspace on a trial with
-- one document and a document link that allows feedback. Everything rolls back.
insert into auth.users (
  instance_id,
  id,
  aud,
  role,
  email,
  encrypted_password,
  email_confirmed_at,
  raw_app_meta_data,
  raw_user_meta_data,
  created_at,
  updated_at,
  confirmation_token,
  email_change,
  email_change_token_new,
  recovery_token
)
values
  (
    '00000000-0000-0000-0000-000000000000',
    '7f000000-0000-4000-8000-000000000001',
    'authenticated',
    'authenticated',
    'feedback-owner@example.test',
    '',
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{}'::jsonb,
    now(),
    now(),
    '',
    '',
    '',
    ''
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '7f000000-0000-4000-8000-000000000002',
    'authenticated',
    'authenticated',
    'feedback-member@example.test',
    '',
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{}'::jsonb,
    now(),
    now(),
    '',
    '',
    '',
    ''
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '7f000000-0000-4000-8000-000000000003',
    'authenticated',
    'authenticated',
    'feedback-outsider@example.test',
    '',
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{}'::jsonb,
    now(),
    now(),
    '',
    '',
    '',
    ''
  );

insert into public.workspaces (id, name, created_by)
values (
  '7f000000-0000-4000-8000-000000000010',
  'Feedback Lockdown Test',
  '7f000000-0000-4000-8000-000000000001'
);

insert into public.workspace_subscriptions (
  workspace_id,
  plan_id,
  billing_interval,
  status,
  trial_started_at,
  trial_ends_at
)
values (
  '7f000000-0000-4000-8000-000000000010',
  'essential',
  'month',
  'trialing',
  now() - interval '1 day',
  now() + interval '13 days'
);

insert into public.workspace_members (
  workspace_id,
  user_id,
  documents_access,
  data_rooms_access_all
)
values (
  '7f000000-0000-4000-8000-000000000010',
  '7f000000-0000-4000-8000-000000000002',
  'viewer',
  'none'
);

insert into public.documents (
  id,
  workspace_id,
  created_by,
  title,
  file_type,
  storage_path,
  size_bytes
)
values (
  '7f000000-0000-4000-8000-000000000020',
  '7f000000-0000-4000-8000-000000000010',
  '7f000000-0000-4000-8000-000000000001',
  'Plan.pdf',
  'pdf',
  'feedback-lockdown-test/plan.pdf',
  10
);

insert into public.links (
  id,
  workspace_id,
  document_id,
  created_by,
  name,
  show_feedback
)
values (
  '7f000000-0000-4000-8000-000000000030',
  '7f000000-0000-4000-8000-000000000010',
  '7f000000-0000-4000-8000-000000000020',
  '7f000000-0000-4000-8000-000000000001',
  'Feedback on',
  true
);

-- The policy and the column ------------------------------------------------

select is(
  (
    select permissive
    from pg_policies
    where schemaname = 'public'
      and tablename = 'feedback'
      and policyname = 'feedback_insert_server_only'
  ),
  'RESTRICTIVE',
  'feedback_insert_server_only is restrictive, so it overrides the open insert policy'
);

select is(
  (
    select cmd
    from pg_policies
    where schemaname = 'public'
      and tablename = 'feedback'
      and policyname = 'feedback_insert_server_only'
  ),
  'INSERT',
  'it covers inserts'
);

select is(
  (
    select array_agg(role_name::text order by role_name::text)
    from pg_policies p, unnest(p.roles) as role_name
    where p.schemaname = 'public'
      and p.tablename = 'feedback'
      and p.policyname = 'feedback_insert_server_only'
  ),
  array['anon', 'authenticated']::text[],
  'it applies to the public and signed-in roles'
);

select is(
  (
    select with_check
    from pg_policies
    where schemaname = 'public'
      and tablename = 'feedback'
      and policyname = 'feedback_insert_server_only'
  ),
  'false',
  'it lets no row through'
);

select policies_are(
  'public',
  'feedback',
  array[
    'feedback_insert_public_via_link',
    'feedback_insert_server_only',
    'feedback_insert_service_role',
    'feedback_select_members'
  ],
  'the earlier feedback policies stay'
);

select has_column(
  'public',
  'feedback',
  'viewer_email',
  'feedback has viewer_email'
);

select col_type_is(
  'public',
  'feedback',
  'viewer_email',
  'text',
  'viewer_email is text'
);

select col_is_null(
  'public',
  'feedback',
  'viewer_email',
  'viewer_email is nullable'
);

-- A viewer posting straight to the database with the public key -------------

set local role anon;

select throws_ok(
  $$
    insert into public.feedback (
      workspace_id, link_id, resource_type, resource_id, submission
    )
    values (
      '7f000000-0000-4000-8000-000000000010',
      '7f000000-0000-4000-8000-000000000030',
      'document',
      '7f000000-0000-4000-8000-000000000020',
      '{"message":"forged"}'::jsonb
    )
  $$,
  '42501',
  null,
  'anon cannot insert feedback, even for an existing link'
);

reset role;

-- Signed-in users with the public key ---------------------------------------

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"7f000000-0000-4000-8000-000000000001","role":"authenticated"}';

select throws_ok(
  $$
    insert into public.feedback (
      workspace_id, link_id, resource_type, resource_id, submission
    )
    values (
      '7f000000-0000-4000-8000-000000000010',
      '7f000000-0000-4000-8000-000000000030',
      'document',
      '7f000000-0000-4000-8000-000000000020',
      '{"message":"forged"}'::jsonb
    )
  $$,
  '42501',
  null,
  'a signed-in owner cannot insert feedback, even for their own link'
);

reset role;

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"7f000000-0000-4000-8000-000000000002","role":"authenticated"}';

select is(
  (
    select count(*)::integer
    from public.links
    where id = '7f000000-0000-4000-8000-000000000030'
  ),
  1,
  'the teammate can see the link'
);

select throws_ok(
  $$
    insert into public.feedback (
      workspace_id, link_id, resource_type, resource_id, submission
    )
    values (
      '7f000000-0000-4000-8000-000000000010',
      '7f000000-0000-4000-8000-000000000030',
      'document',
      '7f000000-0000-4000-8000-000000000020',
      '{"message":"forged"}'::jsonb
    )
  $$,
  '42501',
  null,
  'a signed-in teammate cannot insert feedback, even for a link they can see'
);

reset role;

-- Only the server writes ------------------------------------------------------

set local role service_role;

select lives_ok(
  $$
    insert into public.feedback (
      id, workspace_id, link_id, resource_type, resource_id, submission, viewer_email
    )
    values (
      '7f000000-0000-4000-8000-000000000040',
      '7f000000-0000-4000-8000-000000000010',
      '7f000000-0000-4000-8000-000000000030',
      'document',
      '7f000000-0000-4000-8000-000000000020',
      '{"message":"Useful document"}'::jsonb,
      'jamie@example.com'
    )
  $$,
  'the server role inserts feedback'
);

reset role;

select is(
  (
    select viewer_email
    from public.feedback
    where id = '7f000000-0000-4000-8000-000000000040'
  ),
  'jamie@example.com',
  'viewer_email is stored'
);

-- Members still read ----------------------------------------------------------

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"7f000000-0000-4000-8000-000000000001","role":"authenticated"}';

select is(
  (
    select count(*)::integer
    from public.feedback
    where link_id = '7f000000-0000-4000-8000-000000000030'
  ),
  1,
  'the owner reads the feedback'
);

reset role;

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"7f000000-0000-4000-8000-000000000002","role":"authenticated"}';

select is(
  (
    select viewer_email
    from public.feedback
    where id = '7f000000-0000-4000-8000-000000000040'
  ),
  'jamie@example.com',
  'a teammate reads the feedback and its sender'
);

reset role;

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"7f000000-0000-4000-8000-000000000003","role":"authenticated"}';

select is(
  (
    select count(*)::integer
    from public.feedback
    where link_id = '7f000000-0000-4000-8000-000000000030'
  ),
  0,
  'someone outside the workspace reads none'
);

reset role;

set local role anon;

select is(
  (
    select count(*)::integer
    from public.feedback
    where link_id = '7f000000-0000-4000-8000-000000000030'
  ),
  0,
  'anon reads none'
);

reset role;

select is(
  (
    select count(*)::integer
    from public.feedback
    where link_id = '7f000000-0000-4000-8000-000000000030'
  ),
  1,
  'no forged row was written'
);

select * from finish();

rollback;
