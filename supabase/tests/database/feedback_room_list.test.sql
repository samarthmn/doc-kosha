begin;

select plan(14);

-- Review round 1 (F5). A room's feedback list and export match feedback by
-- the room it belongs to, public.feedback_data_room_id(feedback), so feedback
-- whose link was deleted (link_id set to null) stays in the room's list.
-- Everything rolls back.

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
    '7e000000-0000-4000-8000-000000000001',
    'authenticated',
    'authenticated',
    'feedback-room-owner@example.test',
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
    '7e000000-0000-4000-8000-000000000002',
    'authenticated',
    'authenticated',
    'feedback-room-outsider@example.test',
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
  '7e000000-0000-4000-8000-000000000010',
  'Feedback Room Test',
  '7e000000-0000-4000-8000-000000000001'
);

-- On a trial, so the owner's session can read the workspace's links and files.
insert into public.workspace_subscriptions (
  workspace_id,
  plan_id,
  billing_interval,
  status,
  trial_started_at,
  trial_ends_at
)
values (
  '7e000000-0000-4000-8000-000000000010',
  'essential',
  'month',
  'trialing',
  now() - interval '1 day',
  now() + interval '13 days'
);

insert into public.data_rooms (id, workspace_id, created_by, name)
values (
  '7e000000-0000-4000-8000-000000000020',
  '7e000000-0000-4000-8000-000000000010',
  '7e000000-0000-4000-8000-000000000001',
  'Feedback Room'
);

-- A file in the room and a file outside it.
insert into public.documents (
  id,
  workspace_id,
  created_by,
  title,
  file_type,
  storage_path,
  size_bytes,
  data_room_id
)
values
  (
    '7e000000-0000-4000-8000-000000000031',
    '7e000000-0000-4000-8000-000000000010',
    '7e000000-0000-4000-8000-000000000001',
    'Room file.pdf',
    'pdf',
    'feedback-room-test/room-file.pdf',
    10,
    '7e000000-0000-4000-8000-000000000020'
  ),
  (
    '7e000000-0000-4000-8000-000000000032',
    '7e000000-0000-4000-8000-000000000010',
    '7e000000-0000-4000-8000-000000000001',
    'Loose file.pdf',
    'pdf',
    'feedback-room-test/loose-file.pdf',
    10,
    null
  );

-- Two room links (one is deleted below), the room file's own document link
-- and the loose file's document link.
insert into public.links (
  id,
  workspace_id,
  document_id,
  data_room_id,
  created_by,
  name,
  show_feedback
)
values
  (
    '7e000000-0000-4000-8000-000000000041',
    '7e000000-0000-4000-8000-000000000010',
    null,
    '7e000000-0000-4000-8000-000000000020',
    '7e000000-0000-4000-8000-000000000001',
    'Room link',
    true
  ),
  (
    '7e000000-0000-4000-8000-000000000042',
    '7e000000-0000-4000-8000-000000000010',
    '7e000000-0000-4000-8000-000000000031',
    null,
    '7e000000-0000-4000-8000-000000000001',
    'Room file link',
    true
  ),
  (
    '7e000000-0000-4000-8000-000000000043',
    '7e000000-0000-4000-8000-000000000010',
    '7e000000-0000-4000-8000-000000000032',
    null,
    '7e000000-0000-4000-8000-000000000001',
    'Loose file link',
    true
  ),
  (
    '7e000000-0000-4000-8000-000000000044',
    '7e000000-0000-4000-8000-000000000010',
    null,
    '7e000000-0000-4000-8000-000000000020',
    '7e000000-0000-4000-8000-000000000001',
    'Room link, deleted',
    true
  );

-- f1 to f8, as the events route stores them (a room file's feedback names
-- the file; feedback on the room itself names the room).
insert into public.feedback (
  id,
  workspace_id,
  link_id,
  resource_type,
  resource_id,
  submission
)
values
  -- Through the room link, on the room file.
  ('7e000000-0000-4000-8000-0000000000f1', '7e000000-0000-4000-8000-000000000010',
   '7e000000-0000-4000-8000-000000000041', 'document',
   '7e000000-0000-4000-8000-000000000031', '{"message":"f1"}'),
  -- Through the room link, on the room itself.
  ('7e000000-0000-4000-8000-0000000000f2', '7e000000-0000-4000-8000-000000000010',
   '7e000000-0000-4000-8000-000000000041', 'data_room',
   '7e000000-0000-4000-8000-000000000020', '{"message":"f2"}'),
  -- Through the room file's own document link.
  ('7e000000-0000-4000-8000-0000000000f3', '7e000000-0000-4000-8000-000000000010',
   '7e000000-0000-4000-8000-000000000042', 'document',
   '7e000000-0000-4000-8000-000000000031', '{"message":"f3"}'),
  -- Through the loose file's link.
  ('7e000000-0000-4000-8000-0000000000f4', '7e000000-0000-4000-8000-000000000010',
   '7e000000-0000-4000-8000-000000000043', 'document',
   '7e000000-0000-4000-8000-000000000032', '{"message":"f4"}'),
  -- Link already gone, on the room file.
  ('7e000000-0000-4000-8000-0000000000f5', '7e000000-0000-4000-8000-000000000010',
   null, 'document',
   '7e000000-0000-4000-8000-000000000031', '{"message":"f5"}'),
  -- Link already gone, on the room itself.
  ('7e000000-0000-4000-8000-0000000000f6', '7e000000-0000-4000-8000-000000000010',
   null, 'data_room',
   '7e000000-0000-4000-8000-000000000020', '{"message":"f6"}'),
  -- Link already gone, on the loose file.
  ('7e000000-0000-4000-8000-0000000000f7', '7e000000-0000-4000-8000-000000000010',
   null, 'document',
   '7e000000-0000-4000-8000-000000000032', '{"message":"f7"}'),
  -- Through the room link that is deleted next.
  ('7e000000-0000-4000-8000-0000000000f8', '7e000000-0000-4000-8000-000000000010',
   '7e000000-0000-4000-8000-000000000044', 'document',
   '7e000000-0000-4000-8000-000000000031', '{"message":"f8"}');

delete from public.links
where id = '7e000000-0000-4000-8000-000000000044';

create function pg_temp.room_of(p_feedback_id uuid)
returns uuid
language sql
as $$
  select public.feedback_data_room_id(f)
  from public.feedback f
  where f.id = p_feedback_id
$$;

-- The function ----------------------------------------------------------------

select has_function(
  'public',
  'feedback_data_room_id',
  array['feedback'],
  'feedback has a room it belongs to'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.feedback_data_room_id(public.feedback)',
    'execute'
  )
  and has_function_privilege(
    'authenticated',
    'public.feedback_data_room_id(public.feedback)',
    'execute'
  )
  and has_function_privilege(
    'service_role',
    'public.feedback_data_room_id(public.feedback)',
    'execute'
  ),
  'signed-in members and the server can use it; the public key cannot'
);

select ok(
  not (
    select p.prosecdef
    from pg_proc p
    where p.oid = 'public.feedback_data_room_id(public.feedback)'::regprocedure
  ),
  'it runs with the caller''s rights, so row security still applies'
);

select is(
  (select link_id from public.feedback where id = '7e000000-0000-4000-8000-0000000000f8'),
  null,
  'deleting a link keeps its feedback, without the link'
);

-- Which room each row belongs to ----------------------------------------------

select is(
  pg_temp.room_of('7e000000-0000-4000-8000-0000000000f1'),
  '7e000000-0000-4000-8000-000000000020'::uuid,
  'feedback through a room link belongs to the room'
);

select is(
  pg_temp.room_of('7e000000-0000-4000-8000-0000000000f2'),
  '7e000000-0000-4000-8000-000000000020'::uuid,
  'feedback on the room itself belongs to the room'
);

select is(
  pg_temp.room_of('7e000000-0000-4000-8000-0000000000f3'),
  null,
  'feedback through a room file''s own document link stays with the document'
);

select is(
  pg_temp.room_of('7e000000-0000-4000-8000-0000000000f4'),
  null,
  'feedback on a file outside rooms belongs to no room'
);

select is(
  pg_temp.room_of('7e000000-0000-4000-8000-0000000000f8'),
  '7e000000-0000-4000-8000-000000000020'::uuid,
  'feedback whose room link was deleted still belongs to the room'
);

select is(
  pg_temp.room_of('7e000000-0000-4000-8000-0000000000f6'),
  '7e000000-0000-4000-8000-000000000020'::uuid,
  'feedback on the room whose link was deleted still belongs to the room'
);

select is(
  pg_temp.room_of('7e000000-0000-4000-8000-0000000000f7'),
  null,
  'feedback on a loose file whose link was deleted belongs to no room'
);

-- The room's list, as the owner's session reads it ----------------------------

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"7e000000-0000-4000-8000-000000000001","role":"authenticated"}';

select is(
  (
    select array_agg(f.submission ->> 'message' order by f.submission ->> 'message')
    from public.feedback f
    where public.feedback_data_room_id(f) = '7e000000-0000-4000-8000-000000000020'
  ),
  array['f1', 'f2', 'f5', 'f6', 'f8'],
  'the room lists feedback from its links, including links since deleted'
);

reset role;

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"7e000000-0000-4000-8000-000000000002","role":"authenticated"}';

select is(
  (
    select count(*)::integer
    from public.feedback f
    where public.feedback_data_room_id(f) = '7e000000-0000-4000-8000-000000000020'
  ),
  0,
  'someone outside the workspace sees none of it'
);

reset role;

set local role anon;

select throws_ok(
  $$
    select public.feedback_data_room_id(null::public.feedback)
  $$,
  '42501',
  null,
  'the public key cannot use it'
);

reset role;

select * from finish();

rollback;
