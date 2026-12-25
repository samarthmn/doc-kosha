-- Pre-AI, fix round 7: an audit entry an API key makes keeps the key's name.
--
-- The caller of a Core service may now carry its key's display name
-- (src/server/serviceCaller.ts): { "type": "key", "ref": "key:<id>",
-- "name": "<name>" }. set_audit_actor and the audit trigger already store a
-- name. The functions below write the actor columns of some entries
-- themselves, or pass on a normalized actor, and left it out.
--
-- Additive only: one private helper, and new bodies for five functions. Each
-- body is the one it had (named above it) plus the name of a key. Signatures,
-- rights checks, answers and every other column stay as they were. A caller
-- without a name writes the same entry as before, and a delegated grant
-- (agent) still has none. No existing entry changes.
--
-- Core stores the name it is given. It does not know where keys live.

-- ------------------------------------------------------------
-- 1) The name in a key actor: trimmed, at most 200 characters (the limit of
--    set_audit_actor), or null.
-- ------------------------------------------------------------

create or replace function public.audit_key_actor_name(p_actor jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when jsonb_typeof(p_actor->'name') = 'string'
      then nullif(btrim(left(btrim(p_actor->>'name'), 200)), '')
  end;
$$;

comment on function public.audit_key_actor_name(jsonb) is
  'The display name in a key audit actor, or null. Service role only.';

alter function public.audit_key_actor_name(jsonb) owner to postgres;
revoke all on function public.audit_key_actor_name(jsonb) from public, anon, authenticated;
grant execute on function public.audit_key_actor_name(jsonb) to service_role;

-- ------------------------------------------------------------
-- 2) Library folders and every move (20261222100200_folder_document_services.sql)
-- ------------------------------------------------------------

create or replace function public.organize_record_audit_event(
  p_actor jsonb,
  p_workspace_id uuid,
  p_operation text,
  p_table text,
  p_change text,
  p_resource_id uuid,
  p_data_room_id uuid,
  p_document_id uuid,
  p_old jsonb,
  p_new jsonb
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_type text := p_actor->>'type';
  v_user_id uuid := null;
  v_ref text := null;
  v_name text := null;
  v_email text := null;
begin
  if v_type = 'member' then
    v_user_id := lower(p_actor->>'userId')::uuid;
    select nullif(btrim(coalesce(p.full_name, '')), ''), u.email
      into v_name, v_email
    from auth.users u
    left join public.profiles p on p.id = u.id
    where u.id = v_user_id;
    if not found then
      v_type := 'unknown';
      v_user_id := null;
      v_name := null;
      v_email := null;
    end if;
  elsif v_type in ('key', 'agent') then
    v_ref := p_actor->>'ref';
    if v_type = 'key' then
      v_name := public.audit_key_actor_name(p_actor);
    end if;
  else
    v_type := 'unknown';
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
    v_user_id,
    v_name,
    v_email,
    p_operation,
    p_table,
    p_resource_id,
    p_data_room_id,
    p_document_id,
    jsonb_strip_nulls(
      jsonb_build_object(
        'table', p_table,
        'operation', p_operation,
        'change', p_change,
        'new', p_new,
        'old', p_old
      )
    ),
    v_type,
    v_ref
  );
end;
$$;

-- ------------------------------------------------------------
-- 3) The normalized actor of a room service call
--    (20261222100250_room_document_services.sql)
-- ------------------------------------------------------------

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
    return jsonb_strip_nulls(
      jsonb_build_object(
        'type', 'key',
        'ref', p_actor->>'ref',
        'name', public.audit_key_actor_name(p_actor)
      )
    );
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

-- ------------------------------------------------------------
-- 4) A new room and its folders (20261222100250_room_document_services.sql)
-- ------------------------------------------------------------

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
        actor_name = v_actor->>'name',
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

-- ------------------------------------------------------------
-- 5) A room's name and description (20261222100250_room_document_services.sql)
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
  else
    v_actor_name := v_actor->>'name';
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

-- ------------------------------------------------------------
-- 6) Viewer access of a link (20261222100400_link_access_services.sql)
-- ------------------------------------------------------------

create or replace function public.service_change_link_access(
  p_user_id uuid,
  p_workspace_id uuid,
  p_actor jsonb,
  p_link_id uuid,
  p_mode text,
  p_entries jsonb,
  p_allow_weaken boolean default false
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_max_entries constant integer := 100;
  c_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  c_email_re constant text := '^[^[:space:]@]+@[^[:space:]@]+$';
  v_link public.links;
  v_room_id uuid;
  v_entry jsonb;
  v_list text;
  v_scope text;
  v_subject text;
  v_value text;
  v_target_text text;
  v_target uuid;
  v_email text;
  v_group uuid;
  v_count integer;
  v_changed integer := 0;
  v_allow_before integer;
  v_allow_after integer;
  v_alc_before integer;
  v_alc_after integer;
  v_block_removed integer := 0;
  v_weakened text[] := array[]::text[];
  v_overlap_before text[];
  v_new_overlap text[];
  v_new_direct text[];
  v_actor_type text;
  v_actor_ref text := null;
  v_actor_user uuid := null;
  v_actor_name text := null;
  v_actor_email text := null;
  v_fail jsonb := null;
begin
  if p_user_id is null or p_workspace_id is null or p_link_id is null
    or p_mode is null or p_mode not in ('grant', 'revoke') then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT',
      'message', 'The access change is not valid.');
  end if;
  if not public.link_service_actor_ok(p_user_id, p_actor) then
    return jsonb_build_object('ok', false, 'code', 'INVALID_ACTOR',
      'message', 'The caller is not valid.');
  end if;
  if p_entries is null or jsonb_typeof(p_entries) <> 'array'
    or jsonb_array_length(p_entries) = 0
    or jsonb_array_length(p_entries) > c_max_entries then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT',
      'message', 'Send between 1 and 100 entries.');
  end if;

  -- One change at a time per link.
  select * into v_link
  from public.links l
  where l.id = p_link_id
    and l.workspace_id = p_workspace_id
  for update;
  if not found
    or not public.user_can_read_link_target(p_user_id, p_workspace_id, v_link.document_id, v_link.data_room_id) then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND',
      'message', 'Link not found');
  end if;
  if not public.user_can_edit_link_target(p_user_id, p_workspace_id, v_link.document_id, v_link.data_room_id) then
    return jsonb_build_object('ok', false, 'code', 'FORBIDDEN',
      'message', 'You cannot change who may open this link.');
  end if;

  -- Check every entry before writing anything.
  for v_entry in select e.value from jsonb_array_elements(p_entries) e loop
    if jsonb_typeof(v_entry) <> 'object' then
      return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
        'message', 'An access entry is not valid.');
    end if;
    v_list := v_entry->>'list';
    v_scope := v_entry->>'scope';
    v_subject := v_entry->>'subject';
    v_value := v_entry->>'value';
    v_target_text := nullif(v_entry->>'target_id', '');

    if v_list is null or v_list not in ('allow', 'block')
      or v_scope is null or v_scope not in ('link', 'room', 'folder', 'document')
      or v_subject is null or v_subject not in ('email', 'group')
      or v_value is null then
      return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
        'message', 'An access entry is not valid.');
    end if;
    if v_list = 'block' and v_scope <> 'link' then
      return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
        'message', 'A block list applies to the whole link.');
    end if;
    if v_scope in ('room', 'folder', 'document') and v_link.data_room_id is null then
      return jsonb_build_object('ok', false, 'code', 'INVALID_SCOPE',
        'message', 'Room, folder and document rules apply to data room links only.');
    end if;

    if v_scope in ('folder', 'document') then
      if v_target_text is null or v_target_text !~* c_uuid_re then
        return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
          'message', 'An access entry is not valid.');
      end if;
      v_target := v_target_text::uuid;
      if v_scope = 'folder' and not exists (
        select 1 from public.folders f
        where f.id = v_target
          and f.workspace_id = p_workspace_id
          and f.data_room_id = v_link.data_room_id
      ) then
        return jsonb_build_object('ok', false, 'code', 'TARGET_NOT_FOUND',
          'message', 'One or more folders were not found in this data room.');
      end if;
      if v_scope = 'document' and not exists (
        select 1 from public.documents d
        where d.id = v_target
          and d.workspace_id = p_workspace_id
          and d.data_room_id = v_link.data_room_id
      ) then
        return jsonb_build_object('ok', false, 'code', 'TARGET_NOT_FOUND',
          'message', 'One or more documents were not found in this data room.');
      end if;
    elsif v_target_text is not null then
      return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
        'message', 'An access entry is not valid.');
    end if;

    if v_subject = 'email' then
      if v_value <> lower(trim(v_value)) or char_length(v_value) > 320
        or v_value !~ c_email_re then
        return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
          'message', 'An email address is not valid.');
      end if;
    else
      -- Same answer for a group that does not exist and for another
      -- workspace's group, and nothing about its members.
      if v_value !~* c_uuid_re then
        return jsonb_build_object('ok', false, 'code', 'GROUP_NOT_FOUND',
          'message', 'One or more groups were not found in this workspace.');
      end if;
      v_group := v_value::uuid;
      if not exists (
        select 1 from public.workspace_user_groups g
        where g.id = v_group
          and g.workspace_id = p_workspace_id
      ) then
        return jsonb_build_object('ok', false, 'code', 'GROUP_NOT_FOUND',
          'message', 'One or more groups were not found in this workspace.');
      end if;
    end if;
  end loop;

  perform public.set_audit_actor(p_actor);

  -- Actor columns, as record_audit_event_from_trigger fills them.
  v_actor_type := p_actor->>'type';
  if v_actor_type = 'member' then
    select nullif(trim(both from coalesce(p.full_name, '')), ''), u.email
      into v_actor_name, v_actor_email
    from auth.users u
    left join public.profiles p on p.id = u.id
    where u.id = p_user_id;
    if found then
      v_actor_user := p_user_id;
    else
      v_actor_type := 'unknown';
      v_actor_name := null;
      v_actor_email := null;
    end if;
  else
    v_actor_ref := p_actor->>'ref';
    if v_actor_type = 'key' then
      v_actor_name := public.audit_key_actor_name(p_actor);
    end if;
  end if;

  v_room_id := coalesce(
    v_link.data_room_id,
    (select d.data_room_id from public.documents d where d.id = v_link.document_id)
  );

  select
    (select count(*) from public.link_allowed_emails x where x.link_id = p_link_id)
    + (select count(*) from public.link_allowed_groups x where x.link_id = p_link_id),
    (select count(*) from public.link_alc_allowed_emails x where x.link_id = p_link_id)
    + (select count(*) from public.link_alc_allowed_groups x where x.link_id = p_link_id)
    + (select count(*) from public.link_alc_allowed_folders_emails x where x.link_id = p_link_id)
    + (select count(*) from public.link_alc_allowed_folders_groups x where x.link_id = p_link_id)
    + (select count(*) from public.link_alc_allowed_documents_emails x where x.link_id = p_link_id)
    + (select count(*) from public.link_alc_allowed_documents_groups x where x.link_id = p_link_id)
  into v_allow_before, v_alc_before;

  v_overlap_before := array(
    select o.overlap_email from public.link_access_overlap(p_workspace_id, p_link_id) o
  );

  begin
    for v_entry in select e.value from jsonb_array_elements(p_entries) e loop
      v_list := v_entry->>'list';
      v_scope := v_entry->>'scope';
      v_subject := v_entry->>'subject';
      v_target := null;
      if v_scope in ('folder', 'document') then
        v_target := (v_entry->>'target_id')::uuid;
      end if;
      v_email := null;
      v_group := null;
      if v_subject = 'email' then
        v_email := v_entry->>'value';
      else
        v_group := (v_entry->>'value')::uuid;
      end if;
      v_count := 0;

      if p_mode = 'grant' then
        if v_scope = 'link' and v_list = 'allow' and v_email is not null then
          insert into public.link_allowed_emails (workspace_id, link_id, email, created_by)
          values (p_workspace_id, p_link_id, v_email, p_user_id) on conflict do nothing;
        elsif v_scope = 'link' and v_list = 'allow' then
          insert into public.link_allowed_groups (workspace_id, link_id, group_id, created_by)
          values (p_workspace_id, p_link_id, v_group, p_user_id) on conflict do nothing;
        elsif v_scope = 'link' and v_email is not null then
          insert into public.link_blocked_emails (workspace_id, link_id, email, created_by)
          values (p_workspace_id, p_link_id, v_email, p_user_id) on conflict do nothing;
        elsif v_scope = 'link' then
          insert into public.link_blocked_groups (workspace_id, link_id, group_id, created_by)
          values (p_workspace_id, p_link_id, v_group, p_user_id) on conflict do nothing;
        elsif v_scope = 'room' and v_email is not null then
          insert into public.link_alc_allowed_emails (workspace_id, link_id, email, created_by)
          values (p_workspace_id, p_link_id, v_email, p_user_id) on conflict do nothing;
        elsif v_scope = 'room' then
          insert into public.link_alc_allowed_groups (workspace_id, link_id, group_id, created_by)
          values (p_workspace_id, p_link_id, v_group, p_user_id) on conflict do nothing;
        elsif v_scope = 'folder' and v_email is not null then
          insert into public.link_alc_allowed_folders_emails (workspace_id, link_id, folder_id, email, created_by)
          values (p_workspace_id, p_link_id, v_target, v_email, p_user_id) on conflict do nothing;
        elsif v_scope = 'folder' then
          insert into public.link_alc_allowed_folders_groups (workspace_id, link_id, folder_id, group_id, created_by)
          values (p_workspace_id, p_link_id, v_target, v_group, p_user_id) on conflict do nothing;
        elsif v_email is not null then
          insert into public.link_alc_allowed_documents_emails (workspace_id, link_id, document_id, email, created_by)
          values (p_workspace_id, p_link_id, v_target, v_email, p_user_id) on conflict do nothing;
        else
          insert into public.link_alc_allowed_documents_groups (workspace_id, link_id, document_id, group_id, created_by)
          values (p_workspace_id, p_link_id, v_target, v_group, p_user_id) on conflict do nothing;
        end if;
      else
        if v_scope = 'link' and v_list = 'allow' and v_email is not null then
          delete from public.link_allowed_emails x where x.link_id = p_link_id and x.email = v_email;
        elsif v_scope = 'link' and v_list = 'allow' then
          delete from public.link_allowed_groups x where x.link_id = p_link_id and x.group_id = v_group;
        elsif v_scope = 'link' and v_email is not null then
          delete from public.link_blocked_emails x where x.link_id = p_link_id and x.email = v_email;
        elsif v_scope = 'link' then
          delete from public.link_blocked_groups x where x.link_id = p_link_id and x.group_id = v_group;
        elsif v_scope = 'room' and v_email is not null then
          delete from public.link_alc_allowed_emails x where x.link_id = p_link_id and x.email = v_email;
        elsif v_scope = 'room' then
          delete from public.link_alc_allowed_groups x where x.link_id = p_link_id and x.group_id = v_group;
        elsif v_scope = 'folder' and v_email is not null then
          delete from public.link_alc_allowed_folders_emails x
          where x.link_id = p_link_id and x.folder_id = v_target and x.email = v_email;
        elsif v_scope = 'folder' then
          delete from public.link_alc_allowed_folders_groups x
          where x.link_id = p_link_id and x.folder_id = v_target and x.group_id = v_group;
        elsif v_email is not null then
          delete from public.link_alc_allowed_documents_emails x
          where x.link_id = p_link_id and x.document_id = v_target and x.email = v_email;
        else
          delete from public.link_alc_allowed_documents_groups x
          where x.link_id = p_link_id and x.document_id = v_target and x.group_id = v_group;
        end if;
      end if;
      get diagnostics v_count = row_count;

      if v_count > 0 then
        v_changed := v_changed + 1;
        if p_mode = 'revoke' and v_list = 'block' then
          v_block_removed := v_block_removed + v_count;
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
          v_actor_user,
          v_actor_name,
          v_actor_email,
          case when p_mode = 'grant' then 'link_access_granted' else 'link_access_revoked' end,
          'links',
          p_link_id,
          v_room_id,
          case when v_scope = 'document' then v_target else v_link.document_id end,
          jsonb_strip_nulls(jsonb_build_object(
            'link_id', p_link_id,
            'list', v_list,
            'scope', v_scope,
            'folder_id', case when v_scope = 'folder' then v_target end,
            'document_id', case when v_scope = 'document' then v_target end,
            'subject', v_subject,
            'email', v_email,
            'group_id', v_group
          )),
          v_actor_type,
          v_actor_ref
        );
      end if;
    end loop;

    if p_mode = 'revoke' then
      select
        (select count(*) from public.link_allowed_emails x where x.link_id = p_link_id)
        + (select count(*) from public.link_allowed_groups x where x.link_id = p_link_id),
        (select count(*) from public.link_alc_allowed_emails x where x.link_id = p_link_id)
        + (select count(*) from public.link_alc_allowed_groups x where x.link_id = p_link_id)
        + (select count(*) from public.link_alc_allowed_folders_emails x where x.link_id = p_link_id)
        + (select count(*) from public.link_alc_allowed_folders_groups x where x.link_id = p_link_id)
        + (select count(*) from public.link_alc_allowed_documents_emails x where x.link_id = p_link_id)
        + (select count(*) from public.link_alc_allowed_documents_groups x where x.link_id = p_link_id)
      into v_allow_after, v_alc_after;

      if v_block_removed > 0 then
        v_weakened := v_weakened || 'block_entry_removed'::text;
      end if;
      if v_allow_before > 0 and v_allow_after = 0 then
        v_weakened := v_weakened || 'allow_list_removed'::text;
      end if;
      if v_alc_before > 0 and v_alc_after = 0 then
        v_weakened := v_weakened || 'room_rules_removed'::text;
      end if;

      if cardinality(v_weakened) > 0 and not coalesce(p_allow_weaken, false) then
        v_fail := jsonb_build_object('ok', false, 'code', 'WEAKENING_NOT_ALLOWED',
          'message', 'This change would make the link easier to open. It needs permission to weaken link gates.',
          'reasons', to_jsonb(v_weakened));
        raise exception 'weakening not allowed' using errcode = 'DKA01';
      end if;
    else
      select
        coalesce(array_agg(o.overlap_email order by o.overlap_email), array[]::text[]),
        coalesce(array_agg(o.overlap_email order by o.overlap_email) filter (where o.is_direct), array[]::text[])
      into v_new_overlap, v_new_direct
      from public.link_access_overlap(p_workspace_id, p_link_id) o
      where not (o.overlap_email = any(v_overlap_before));

      if cardinality(v_new_overlap) > 0 then
        v_fail := jsonb_build_object('ok', false, 'code', 'OVERLAPPING_RULES',
          'message', case
            when cardinality(v_new_direct) > 0 then
              'These emails would be both allowed and blocked: '
              || array_to_string(v_new_direct[1:6], ', ')
              || '. Revoke one of the rules first.'
            else
              'A group in this change shares people with the other list. Revoke one of the rules first.'
          end);
        raise exception 'overlapping rules' using errcode = 'DKA01';
      end if;
    end if;
  exception when sqlstate 'DKA01' then
    -- Everything in this block (rows and audit entries) is undone.
    return v_fail;
  end;

  return jsonb_build_object(
    'ok', true,
    'changed', v_changed > 0,
    'changed_entries', v_changed,
    'weakened', to_jsonb(v_weakened),
    'rules', public.link_access_rules(p_link_id)
  );
end;
$$;
