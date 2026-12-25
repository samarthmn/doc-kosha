-- Pre-AI, "rooms-docs" line (items 9 and 10; item 1's gap A): Core reads and
-- writes behind the room and document services for an explicit caller
-- (src/modules/data-rooms/server/roomService.ts and
-- src/modules/documents/server/documentService.ts).
--
-- Additive only: six new functions. No table, column, policy, trigger or
-- existing function changes. create_data_room_with_tree is called, not edited.
--
-- 1) Keyset pages, ordered by (created_at, id), service role only:
--    - service_list_data_rooms: the rooms of a workspace the named user may
--      read (user_can_access_data_room, item 1);
--    - service_list_data_room_tree: a room's folders and documents together;
--    - service_list_documents: the documents of the workspace library or of
--      one room, optionally of one folder or of the top level only;
--    - service_list_document_versions: a document's previous versions,
--      newest first (the order of the app's version history), keyset on
--      (replaced_at, id).
--    The services check the caller's rights before they call the tree,
--    document and version lists; the room list filters by the user itself.
--    Each function returns at most 201 rows (a page of up to 200 and one to
--    tell whether more follow).
--
-- 2) create_data_room_with_tree_for_caller: the room builder for a caller
--    whose audit actor may be an API key or a delegated grant.
--    create_data_room_with_tree refuses any actor that is not a member and
--    sets the member as the audit actor itself. This wrapper:
--    - checks user_can_create_data_room for the member;
--    - for a key or grant actor, turns the caller's request key into one of
--      its own ("x." and the sha256 of the actor reference and the key), so
--      the same key from the same key or grant returns the first room and two
--      keys of one member never share a room;
--    - calls create_data_room_with_tree with the member actor (permission and
--      created_by, as plan v1 says);
--    - after a first (not replayed) creation by a key or grant, rewrites the
--      actor columns of the audit rows that call wrote for the new room in
--      this transaction (the room, its folders and the creator's room
--      membership), to what set_audit_actor would have recorded for that
--      actor: actor_type key or agent, actor_ref the reference, and no member
--      user, name or email. Only rows of a room created in this transaction
--      can match: the room id is new and other transactions cannot reference
--      it before this one commits.
--
-- 3) update_data_room_for_caller: name and description of a room (room
--    disable is out of scope). It locks the room, checks the user's rights
--    (no read right answers NOT_FOUND, as for a missing room; read without
--    edit answers FORBIDDEN), validates the fields with the room builder's
--    rules, sets the audit actor, writes, and records the audit row itself:
--    record_audit_event_from_trigger records room creation only (item 1,
--    gap E). The row has the trigger's shape (event_type update,
--    resource_type data_rooms, metadata table/operation/new/old), so
--    audit_event_action names it data_room.updated ("Updated data room").
--    A call that changes nothing writes nothing.
--
-- Expected refusals are returned as { ok: false, code, message } before
-- anything is written. Any other error raises and the transaction leaves
-- nothing behind.

-- ------------------------------------------------------------
-- 1) Keyset lists
-- ------------------------------------------------------------

create or replace function public.service_list_data_rooms(
  p_user_id uuid,
  p_workspace_id uuid,
  p_after_created_at timestamptz,
  p_after_id uuid,
  p_limit integer
)
returns table (
  id uuid,
  workspace_id uuid,
  name text,
  description text,
  is_disabled boolean,
  created_by uuid,
  created_at timestamptz
)
language sql
stable
set search_path = ''
as $$
  select
    dr.id,
    dr.workspace_id,
    dr.name,
    dr.description,
    dr.is_disabled,
    dr.created_by,
    dr.created_at
  from public.data_rooms dr
  where p_user_id is not null
    and dr.workspace_id = p_workspace_id
    and (
      p_after_created_at is null
      or (dr.created_at, dr.id) > (p_after_created_at, p_after_id)
    )
    and public.user_can_access_data_room(p_user_id, dr.id)
  order by dr.created_at, dr.id
  limit least(greatest(coalesce(p_limit, 51), 1), 201);
$$;

comment on function public.service_list_data_rooms(uuid, uuid, timestamptz, uuid, integer) is
  'One keyset page (created_at, id) of the rooms of a workspace that the named user may read. Service role only.';

create or replace function public.service_list_data_room_tree(
  p_workspace_id uuid,
  p_data_room_id uuid,
  p_after_created_at timestamptz,
  p_after_id uuid,
  p_limit integer
)
returns table (
  kind text,
  id uuid,
  parent_id uuid,
  name text,
  file_type text,
  size_bytes bigint,
  created_at timestamptz
)
language sql
stable
set search_path = ''
as $$
  select e.kind, e.id, e.parent_id, e.name, e.file_type, e.size_bytes, e.created_at
  from (
    select
      'folder'::text as kind,
      f.id,
      f.parent_folder_id as parent_id,
      f.name,
      null::text as file_type,
      null::bigint as size_bytes,
      f.created_at
    from public.folders f
    where f.workspace_id = p_workspace_id
      and f.data_room_id = p_data_room_id
    union all
    select
      'document'::text,
      d.id,
      d.folder_id,
      d.title,
      d.file_type,
      d.size_bytes,
      d.created_at
    from public.documents d
    where d.workspace_id = p_workspace_id
      and d.data_room_id = p_data_room_id
  ) e
  where p_after_created_at is null
    or (e.created_at, e.id) > (p_after_created_at, p_after_id)
  order by e.created_at, e.id
  limit least(greatest(coalesce(p_limit, 51), 1), 201);
$$;

comment on function public.service_list_data_room_tree(uuid, uuid, timestamptz, uuid, integer) is
  'One keyset page (created_at, id) of a room''s folders and documents together. The caller''s rights are checked before the call. Service role only.';

create or replace function public.service_list_documents(
  p_workspace_id uuid,
  p_data_room_id uuid,
  p_folder_scope text,
  p_folder_id uuid,
  p_after_created_at timestamptz,
  p_after_id uuid,
  p_limit integer
)
returns table (
  id uuid,
  workspace_id uuid,
  data_room_id uuid,
  folder_id uuid,
  title text,
  file_type text,
  size_bytes bigint,
  num_pages integer,
  conversion_status text,
  storage_path text,
  created_by uuid,
  created_at timestamptz,
  updated_at timestamptz
)
language sql
stable
set search_path = ''
as $$
  select
    d.id,
    d.workspace_id,
    d.data_room_id,
    d.folder_id,
    d.title,
    d.file_type,
    d.size_bytes,
    d.num_pages,
    d.conversion_status,
    d.storage_path,
    d.created_by,
    d.created_at,
    d.updated_at
  from public.documents d
  where d.workspace_id = p_workspace_id
    and (
      (p_data_room_id is null and d.data_room_id is null)
      or d.data_room_id = p_data_room_id
    )
    and (
      p_folder_scope = 'any'
      or (p_folder_scope = 'top' and d.folder_id is null)
      or (p_folder_scope = 'folder' and d.folder_id = p_folder_id)
    )
    and (
      p_after_created_at is null
      or (d.created_at, d.id) > (p_after_created_at, p_after_id)
    )
  order by d.created_at, d.id
  limit least(greatest(coalesce(p_limit, 51), 1), 201);
$$;

comment on function public.service_list_documents(uuid, uuid, text, uuid, timestamptz, uuid, integer) is
  'One keyset page (created_at, id) of the workspace library (p_data_room_id null) or of one room; p_folder_scope any, top or folder. The caller''s rights are checked before the call. Service role only.';

-- A previous version became current when the one before it was replaced, or
-- when the document was created for the oldest one. Pruned entries whose
-- metadata is past the app's one-year cleanup are left out, as the app's
-- version history removes them before it lists.
create or replace function public.service_list_document_versions(
  p_workspace_id uuid,
  p_document_id uuid,
  p_before_replaced_at timestamptz,
  p_before_id uuid,
  p_limit integer
)
returns table (
  id uuid,
  title text,
  file_type text,
  size_bytes bigint,
  state text,
  became_current_at timestamptz,
  replaced_at timestamptz
)
language sql
stable
set search_path = ''
as $$
  with visible as (
    select
      v.id,
      v.title,
      v.file_type,
      v.size_bytes,
      v.state,
      v.replaced_at,
      lead(v.replaced_at) over (order by v.replaced_at desc, v.id desc) as older_replaced_at
    from public.document_versions v
    where v.workspace_id = p_workspace_id
      and v.document_id = p_document_id
      and not (
        v.state = 'pruned'
        and v.pruned_at is not null
        and v.pruned_at < now() - interval '365 days'
      )
  )
  select
    visible.id,
    visible.title,
    visible.file_type,
    visible.size_bytes,
    visible.state,
    coalesce(
      visible.older_replaced_at,
      (
        select d.created_at
        from public.documents d
        where d.id = p_document_id
          and d.workspace_id = p_workspace_id
      ),
      visible.replaced_at
    ) as became_current_at,
    visible.replaced_at
  from visible
  where p_before_replaced_at is null
    or (visible.replaced_at, visible.id) < (p_before_replaced_at, p_before_id)
  order by visible.replaced_at desc, visible.id desc
  limit least(greatest(coalesce(p_limit, 51), 1), 201);
$$;

comment on function public.service_list_document_versions(uuid, uuid, timestamptz, uuid, integer) is
  'One keyset page of a document''s previous versions, newest first (replaced_at desc, id desc). The caller''s rights are checked before the call. Service role only.';

-- ------------------------------------------------------------
-- 2) Room builder for a caller
-- ------------------------------------------------------------

-- The audit actor of a caller: a member (the caller's own user), a key
-- (key:<id>) or a grant (grant:<id>). Same rules as serviceCallerSchema in
-- src/server/serviceCaller.ts. Null when the actor is not valid.
create or replace function public.service_caller_audit_actor(
  p_user_id uuid,
  p_actor jsonb
)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  c_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  c_key_ref_re constant text := '^key:[A-Za-z0-9][A-Za-z0-9._-]{0,195}$';
  c_grant_ref_re constant text := '^grant:[A-Za-z0-9][A-Za-z0-9._-]{0,193}$';
begin
  if p_user_id is null
    or p_actor is null
    or jsonb_typeof(p_actor) <> 'object'
    or coalesce(jsonb_typeof(p_actor->'type'), 'null') <> 'string' then
    return null;
  end if;

  if p_actor->>'type' = 'member' then
    if coalesce(jsonb_typeof(p_actor->'userId'), 'null') <> 'string'
      or (p_actor->>'userId') !~* c_uuid_re then
      return null;
    end if;
    -- Cast only once the text is known to be a uuid.
    if lower(p_actor->>'userId')::uuid <> p_user_id then
      return null;
    end if;
    return jsonb_build_object('type', 'member', 'userId', p_user_id::text);
  end if;

  if p_actor->>'type' = 'key' then
    if coalesce(jsonb_typeof(p_actor->'ref'), 'null') <> 'string'
      or (p_actor->>'ref') !~ c_key_ref_re then
      return null;
    end if;
    return jsonb_build_object('type', 'key', 'ref', p_actor->>'ref');
  end if;

  if p_actor->>'type' = 'agent' then
    if coalesce(jsonb_typeof(p_actor->'ref'), 'null') <> 'string'
      or (p_actor->>'ref') !~ c_grant_ref_re then
      return null;
    end if;
    return jsonb_build_object('type', 'agent', 'ref', p_actor->>'ref');
  end if;

  return null;
end;
$$;

comment on function public.service_caller_audit_actor(uuid, jsonb) is
  'The normalized audit actor of a service caller (member = the caller''s own user, key:<id>, grant:<id>), or null when it is not valid. Service role only.';

create or replace function public.create_data_room_with_tree_for_caller(
  p_workspace_id uuid,
  p_user_id uuid,
  p_actor jsonb,
  p_request_key text,
  p_name text,
  p_description text,
  p_folders jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_request_key_re constant text := '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$';
  v_actor jsonb;
  v_request_key text;
  v_result jsonb;
  v_room_id uuid;
begin
  v_actor := public.service_caller_audit_actor(p_user_id, p_actor);
  if v_actor is null then
    return jsonb_build_object(
      'ok', false,
      'code', 'INVALID_ACTOR',
      'message', 'The caller is not valid.'
    );
  end if;

  if p_workspace_id is null
    or not public.user_can_create_data_room(p_user_id, p_workspace_id) then
    return jsonb_build_object(
      'ok', false,
      'code', 'FORBIDDEN',
      'message', 'You cannot create data rooms in this workspace.'
    );
  end if;

  if p_request_key is null or p_request_key !~ c_request_key_re then
    return jsonb_build_object(
      'ok', false,
      'code', 'INVALID_REQUEST_KEY',
      'message', 'The request key must be 1 to 200 letters, digits, ".", "_", ":" or "-".'
    );
  end if;

  if v_actor->>'type' = 'member' then
    v_request_key := p_request_key;
  else
    v_request_key := 'x.' || encode(
      sha256(convert_to((v_actor->>'ref') || chr(10) || p_request_key, 'UTF8')),
      'hex'
    );
  end if;

  v_result := public.create_data_room_with_tree(
    p_workspace_id,
    jsonb_build_object('type', 'member', 'userId', p_user_id::text),
    v_request_key,
    p_name,
    p_description,
    p_folders
  );

  if v_actor->>'type' <> 'member'
    and jsonb_typeof(v_result) = 'object'
    and (v_result->>'ok')::boolean is true
    and (v_result->>'replayed')::boolean is false then
    v_room_id := (v_result->'room'->>'id')::uuid;

    update public.audit_events e
    set actor_type = v_actor->>'type',
        actor_ref = v_actor->>'ref',
        actor_user_id = null,
        actor_name = null,
        actor_email = null
    where e.workspace_id = p_workspace_id
      and e.data_room_id = v_room_id
      and e.created_at = now()
      and e.actor_type = 'member'
      and e.actor_user_id = p_user_id;
  end if;

  return v_result;
end;
$$;

comment on function public.create_data_room_with_tree_for_caller(uuid, uuid, jsonb, text, text, text, jsonb) is
  'create_data_room_with_tree for a service caller: the member creates the room; a key or grant actor gets its own request keys and is named on the new room''s audit rows. Service role only.';

-- ------------------------------------------------------------
-- 3) Room name and description for a caller
-- ------------------------------------------------------------

create or replace function public.update_data_room_for_caller(
  p_workspace_id uuid,
  p_data_room_id uuid,
  p_user_id uuid,
  p_actor jsonb,
  p_set_name boolean,
  p_name text,
  p_set_description boolean,
  p_description text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_max_room_name constant integer := 200;
  c_max_description constant integer := 2000;
  v_actor jsonb;
  v_old public.data_rooms%rowtype;
  v_new public.data_rooms%rowtype;
  v_name text;
  v_description text;
  v_previous_actor text;
  v_actor_user_id uuid := null;
  v_actor_name text := null;
  v_actor_email text := null;
  v_actor_type text;
begin
  v_actor := public.service_caller_audit_actor(p_user_id, p_actor);
  if v_actor is null then
    return jsonb_build_object(
      'ok', false,
      'code', 'INVALID_ACTOR',
      'message', 'The caller is not valid.'
    );
  end if;

  select *
  into v_old
  from public.data_rooms dr
  where dr.id = p_data_room_id
    and dr.workspace_id = p_workspace_id
  for update;

  if not found or not public.user_can_access_data_room(p_user_id, p_data_room_id) then
    return jsonb_build_object(
      'ok', false,
      'code', 'NOT_FOUND',
      'message', 'Not found'
    );
  end if;

  if not public.user_can_edit_data_room(p_user_id, p_data_room_id) then
    return jsonb_build_object(
      'ok', false,
      'code', 'FORBIDDEN',
      'message', 'You cannot edit this data room.'
    );
  end if;

  v_name := v_old.name;
  if coalesce(p_set_name, false) then
    v_name := nullif(btrim(coalesce(p_name, '')), '');
    if v_name is null or char_length(v_name) > c_max_room_name then
      return jsonb_build_object(
        'ok', false,
        'code', 'INVALID_ROOM',
        'message', format('The room name must be 1 to %s characters.', c_max_room_name)
      );
    end if;
  end if;

  v_description := v_old.description;
  if coalesce(p_set_description, false) then
    v_description := nullif(btrim(coalesce(p_description, '')), '');
    if v_description is not null and char_length(v_description) > c_max_description then
      return jsonb_build_object(
        'ok', false,
        'code', 'INVALID_ROOM',
        'message', format('The description must be at most %s characters.', c_max_description)
      );
    end if;
  end if;

  if v_name is not distinct from v_old.name
    and v_description is not distinct from v_old.description then
    return jsonb_build_object('ok', true, 'changed', false, 'room', to_jsonb(v_old));
  end if;

  v_previous_actor := current_setting('dockosha.audit_actor', true);
  perform public.set_audit_actor(v_actor);

  update public.data_rooms dr
  set name = v_name,
      description = v_description
  where dr.id = p_data_room_id
    and dr.workspace_id = p_workspace_id
  returning * into v_new;

  -- The actor columns as record_audit_event_from_trigger writes them for an
  -- explicit actor without a session.
  v_actor_type := v_actor->>'type';
  if v_actor_type = 'member' then
    select nullif(btrim(coalesce(p.full_name, '')), ''), u.email
    into v_actor_name, v_actor_email
    from auth.users u
    left join public.profiles p on p.id = u.id
    where u.id = p_user_id;
    if found then
      v_actor_user_id := p_user_id;
    else
      v_actor_type := 'unknown';
      v_actor_name := null;
      v_actor_email := null;
    end if;
  end if;

  insert into public.audit_events (
    workspace_id,
    actor_user_id,
    actor_name,
    actor_email,
    event_type,
    resource_type,
    resource_id,
    data_room_id,
    document_id,
    metadata,
    actor_type,
    actor_ref
  )
  values (
    p_workspace_id,
    v_actor_user_id,
    v_actor_name,
    v_actor_email,
    'update',
    'data_rooms',
    p_data_room_id,
    p_data_room_id,
    null,
    jsonb_strip_nulls(
      jsonb_build_object(
        'table', 'data_rooms',
        'operation', 'update',
        'new', to_jsonb(v_new),
        'old', to_jsonb(v_old)
      )
    ),
    v_actor_type,
    case when v_actor_type in ('key', 'agent') then v_actor->>'ref' else null end
  );

  perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);

  return jsonb_build_object('ok', true, 'changed', true, 'room', to_jsonb(v_new));
end;
$$;

comment on function public.update_data_room_for_caller(uuid, uuid, uuid, jsonb, boolean, text, boolean, text) is
  'Changes a room''s name and description for a service caller after checking the user''s rights, and records the audit row. Service role only.';

-- ------------------------------------------------------------
-- 4) Owner and grants: service role only
-- ------------------------------------------------------------

alter function public.service_list_data_rooms(uuid, uuid, timestamptz, uuid, integer) owner to postgres;
alter function public.service_list_data_room_tree(uuid, uuid, timestamptz, uuid, integer) owner to postgres;
alter function public.service_list_documents(uuid, uuid, text, uuid, timestamptz, uuid, integer) owner to postgres;
alter function public.service_list_document_versions(uuid, uuid, timestamptz, uuid, integer) owner to postgres;
alter function public.service_caller_audit_actor(uuid, jsonb) owner to postgres;
alter function public.create_data_room_with_tree_for_caller(uuid, uuid, jsonb, text, text, text, jsonb) owner to postgres;
alter function public.update_data_room_for_caller(uuid, uuid, uuid, jsonb, boolean, text, boolean, text) owner to postgres;

revoke all on function public.service_list_data_rooms(uuid, uuid, timestamptz, uuid, integer) from public, anon, authenticated;
revoke all on function public.service_list_data_room_tree(uuid, uuid, timestamptz, uuid, integer) from public, anon, authenticated;
revoke all on function public.service_list_documents(uuid, uuid, text, uuid, timestamptz, uuid, integer) from public, anon, authenticated;
revoke all on function public.service_list_document_versions(uuid, uuid, timestamptz, uuid, integer) from public, anon, authenticated;
revoke all on function public.service_caller_audit_actor(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.create_data_room_with_tree_for_caller(uuid, uuid, jsonb, text, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.update_data_room_for_caller(uuid, uuid, uuid, jsonb, boolean, text, boolean, text) from public, anon, authenticated;

grant execute on function public.service_list_data_rooms(uuid, uuid, timestamptz, uuid, integer) to service_role;
grant execute on function public.service_list_data_room_tree(uuid, uuid, timestamptz, uuid, integer) to service_role;
grant execute on function public.service_list_documents(uuid, uuid, text, uuid, timestamptz, uuid, integer) to service_role;
grant execute on function public.service_list_document_versions(uuid, uuid, timestamptz, uuid, integer) to service_role;
grant execute on function public.service_caller_audit_actor(uuid, jsonb) to service_role;
grant execute on function public.create_data_room_with_tree_for_caller(uuid, uuid, jsonb, text, text, text, jsonb) to service_role;
grant execute on function public.update_data_room_for_caller(uuid, uuid, uuid, jsonb, boolean, text, boolean, text) to service_role;
