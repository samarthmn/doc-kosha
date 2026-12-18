-- Sprint 3, task 11: create a room and its folder tree in one operation.
--
-- Additive only:
-- - table data_room_create_requests: one row per (workspace, actor, request
--   key), so a repeated request returns the first room;
-- - function data_room_tree_result(...): the answer for a created room
--   (plain function, service role only);
-- - function create_data_room_with_tree(...): checks the explicit actor's
--   right to create rooms, validates the room fields and the tree, and
--   inserts the room and every folder in one transaction under that actor.
--
-- Why security definer with an explicit actor, not caller's rights:
-- - The audit actor is set with set_audit_actor(jsonb), which only the service
--   role may execute. A caller's-rights function called with the user's session
--   could not set it.
-- - Called through the service role, row-level security does not apply and
--   has_workspace_role() answers true for every workspace, so the existing
--   policies and can_create_data_room() cannot judge the actor. The function
--   therefore repeats can_create_data_room()'s rule for the named user:
--   active entitlement, and the workspace owner or a member whose
--   data_rooms_access_all is 'editor'.
-- - Folder inserts need can_edit_data_room() on the new room. Every actor that
--   passes the rule above passes it too (owner, or data_rooms_access_all
--   'editor'), so no further check is needed for the folders.
-- - Execute is granted to the service role only. The route passes the
--   signed-in user as the actor; nothing else can name an actor.
--
-- Existing behaviour that still applies unchanged, because the rows go
-- through the same tables: the default columns (is_disabled false,
-- created_at now()), trg_data_room_creator_membership (a non-owner creator
-- becomes a room editor), the audit triggers on data_rooms, folders and
-- data_room_members (now carrying the explicit actor), the deletion-claim
-- fence on folders and the case-insensitive sibling name index on folders.
-- No plan limits the number of rooms today (PLAN_LIMITS.maxDataRooms is null
-- on every plan) and the "New data room" dialog checks none at creation, so
-- none is checked here either.
--
-- Limits mirror src/lib/constants.ts: ROOM_TREE_MAX_FOLDERS (1,000) and
-- ROOM_TREE_MAX_DEPTH (10; a folder at the room's top level has depth 1).
-- Folder names follow /api/folders/rename: trimmed, 1 to 120 characters, no
-- "/" or "\". Siblings may not share a name (case-insensitive), as the
-- folders_unique_name_ci index requires.
--
-- Expected refusals are returned as { ok: false, code, message } before
-- anything is written. Any other error raises, and the transaction leaves no
-- room, folder, request row or audit row behind.

set search_path = public, auth;

-- ------------------------------------------------------------
-- 1) Request keys
-- ------------------------------------------------------------

create table if not exists public.data_room_create_requests (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  actor_user_id uuid not null references auth.users(id) on delete cascade,
  request_key text not null
    constraint data_room_create_requests_key_check
    check (request_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'),
  request_fingerprint text not null,
  -- Set in the same transaction that creates the room. Null afterwards only
  -- when the room was deleted since.
  data_room_id uuid references public.data_rooms(id) on delete set null,
  -- { "<request folder key>": "<folder id>" } for the folders this request made.
  folder_keys jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  primary key (workspace_id, actor_user_id, request_key)
);

create index if not exists data_room_create_requests_room_idx
  on public.data_room_create_requests (data_room_id);

comment on table public.data_room_create_requests is
  'Request keys of create_data_room_with_tree: a repeated key from the same actor in the same workspace returns the first room. Service role only.';

alter table public.data_room_create_requests enable row level security;

revoke all on table public.data_room_create_requests from public, anon, authenticated;
grant select, insert, update, delete on table public.data_room_create_requests to service_role;

-- ------------------------------------------------------------
-- 2) Result of a created (or replayed) request
-- ------------------------------------------------------------

create or replace function public.data_room_tree_result(
  p_data_room_id uuid,
  p_folder_keys jsonb,
  p_replayed boolean
)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  with keyed as (
    select k.key as folder_key, k.value::uuid as folder_id
    from jsonb_each_text(coalesce(p_folder_keys, '{}'::jsonb)) as k(key, value)
  ),
  folder_rows as (
    select
      keyed.folder_key,
      parent_keyed.folder_key as parent_key,
      f.id,
      f.parent_folder_id,
      f.name,
      f.created_at
    from keyed
    join public.folders f
      on f.id = keyed.folder_id
     and f.data_room_id = p_data_room_id
    left join keyed as parent_keyed
      on parent_keyed.folder_id = f.parent_folder_id
  )
  select jsonb_build_object(
    'ok', true,
    'replayed', p_replayed,
    'room', (
      select jsonb_build_object(
        'id', dr.id,
        'workspace_id', dr.workspace_id,
        'name', dr.name,
        'description', dr.description,
        'created_by', dr.created_by,
        'created_at', dr.created_at,
        'is_disabled', dr.is_disabled
      )
      from public.data_rooms dr
      where dr.id = p_data_room_id
    ),
    'folders', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'key', fr.folder_key,
            'parentKey', fr.parent_key,
            'id', fr.id,
            'parent_folder_id', fr.parent_folder_id,
            'name', fr.name,
            'created_at', fr.created_at
          )
          order by fr.created_at, fr.folder_key
        )
        from folder_rows fr
      ),
      '[]'::jsonb
    )
  );
$$;

comment on function public.data_room_tree_result(uuid, jsonb, boolean) is
  'Answer of create_data_room_with_tree: the room and the folders a request made, with their request keys. Service role only.';

-- ------------------------------------------------------------
-- 3) create_data_room_with_tree
-- ------------------------------------------------------------

create or replace function public.create_data_room_with_tree(
  p_workspace_id uuid,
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
set search_path = public, pg_temp
as $$
declare
  c_max_folders constant integer := 1000;
  c_max_depth constant integer := 10;
  c_max_folder_name constant integer := 120;
  c_max_folder_key constant integer := 200;
  c_max_room_name constant integer := 200;
  c_max_description constant integer := 2000;
  c_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  c_request_key_re constant text := '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$';
  v_user_id uuid;
  v_allowed boolean;
  v_name text;
  v_description text;
  v_folders jsonb;
  v_element jsonb;
  v_index bigint;
  v_key text;
  v_parent_key text;
  v_folder_name text;
  v_seen_keys jsonb := '{}'::jsonb;
  v_nodes jsonb := '[]'::jsonb;
  v_node_count integer := 0;
  v_reached integer := 0;
  v_deepest integer := 0;
  v_plan jsonb := '[]'::jsonb;
  v_folder_ids jsonb := '{}'::jsonb;
  v_fingerprint text;
  v_claimed integer := 0;
  v_existing public.data_room_create_requests%rowtype;
  v_previous_actor text;
  v_room_id uuid;
  v_depth integer;
begin
  -- Actor: a member with a user id. Rooms need a creating user
  -- (data_rooms.created_by), so key, agent and system actors are refused.
  if p_actor is null
    or jsonb_typeof(p_actor) <> 'object'
    or p_actor->>'type' is distinct from 'member'
    or coalesce(jsonb_typeof(p_actor->'userId'), 'null') <> 'string'
    or (p_actor->>'userId') !~* c_uuid_re then
    return jsonb_build_object(
      'ok', false,
      'code', 'INVALID_ACTOR',
      'message', 'The actor must be a workspace member.'
    );
  end if;
  v_user_id := lower(p_actor->>'userId')::uuid;

  if p_workspace_id is null then
    return jsonb_build_object(
      'ok', false,
      'code', 'FORBIDDEN',
      'message', 'You cannot create data rooms in this workspace.'
    );
  end if;

  -- Same rule as can_create_data_room(), for the named user.
  select
    exists (select 1 from auth.users u where u.id = v_user_id)
    and (
      exists (
        select 1
        from public.workspaces w
        where w.id = p_workspace_id
          and w.created_by = v_user_id
      )
      or exists (
        select 1
        from public.workspace_members wm
        where wm.workspace_id = p_workspace_id
          and wm.user_id = v_user_id
          and wm.data_rooms_access_all = 'editor'::public.access_level
      )
    )
  into v_allowed;

  if not coalesce(v_allowed, false) then
    return jsonb_build_object(
      'ok', false,
      'code', 'FORBIDDEN',
      'message', 'You cannot create data rooms in this workspace.'
    );
  end if;

  if not public.workspace_has_entitlement(p_workspace_id) then
    return jsonb_build_object(
      'ok', false,
      'code', 'SUBSCRIPTION_INACTIVE',
      'message', 'This workspace has no active subscription.'
    );
  end if;

  -- Request key.
  if p_request_key is null or p_request_key !~ c_request_key_re then
    return jsonb_build_object(
      'ok', false,
      'code', 'INVALID_REQUEST_KEY',
      'message', 'The request key must be 1 to 200 letters, digits, ".", "_", ":" or "-".'
    );
  end if;

  -- Room fields.
  v_name := nullif(btrim(coalesce(p_name, '')), '');
  if v_name is null or char_length(v_name) > c_max_room_name then
    return jsonb_build_object(
      'ok', false,
      'code', 'INVALID_ROOM',
      'message', format('The room name must be 1 to %s characters.', c_max_room_name)
    );
  end if;

  v_description := nullif(btrim(coalesce(p_description, '')), '');
  if v_description is not null and char_length(v_description) > c_max_description then
    return jsonb_build_object(
      'ok', false,
      'code', 'INVALID_ROOM',
      'message', format('The description must be at most %s characters.', c_max_description)
    );
  end if;

  -- Tree: a flat list [{ key, parentKey, name }].
  v_folders := coalesce(p_folders, '[]'::jsonb);
  if jsonb_typeof(v_folders) = 'null' then
    v_folders := '[]'::jsonb;
  end if;
  if jsonb_typeof(v_folders) <> 'array' then
    return jsonb_build_object(
      'ok', false,
      'code', 'INVALID_TREE',
      'message', 'Folders must be a list.'
    );
  end if;
  if jsonb_array_length(v_folders) > c_max_folders then
    return jsonb_build_object(
      'ok', false,
      'code', 'TOO_MANY_FOLDERS',
      'message', format('A room can be created with at most %s folders.', c_max_folders)
    );
  end if;

  for v_element, v_index in
    select t.element, t.ord
    from jsonb_array_elements(v_folders) with ordinality as t(element, ord)
  loop
    if jsonb_typeof(v_element) <> 'object' then
      return jsonb_build_object(
        'ok', false,
        'code', 'INVALID_TREE',
        'message', format('Folder %s is not an object.', v_index)
      );
    end if;

    if coalesce(jsonb_typeof(v_element->'key'), 'null') <> 'string'
      or char_length(v_element->>'key') = 0
      or char_length(v_element->>'key') > c_max_folder_key then
      return jsonb_build_object(
        'ok', false,
        'code', 'INVALID_TREE',
        'message', format('Folder %s needs a key of 1 to %s characters.', v_index, c_max_folder_key)
      );
    end if;
    v_key := v_element->>'key';

    if v_seen_keys ? v_key then
      return jsonb_build_object(
        'ok', false,
        'code', 'DUPLICATE_KEY',
        'message', format('Folder %s repeats the key of an earlier folder.', v_index)
      );
    end if;

    v_parent_key := null;
    if coalesce(jsonb_typeof(v_element->'parentKey'), 'null') <> 'null' then
      if jsonb_typeof(v_element->'parentKey') <> 'string'
        or char_length(v_element->>'parentKey') = 0
        or char_length(v_element->>'parentKey') > c_max_folder_key then
        return jsonb_build_object(
          'ok', false,
          'code', 'INVALID_TREE',
          'message', format('Folder %s has an invalid parentKey.', v_index)
        );
      end if;
      v_parent_key := v_element->>'parentKey';
      if v_parent_key = v_key then
        return jsonb_build_object(
          'ok', false,
          'code', 'TREE_CYCLE',
          'message', format('Folder %s is its own parent.', v_index)
        );
      end if;
    end if;

    if coalesce(jsonb_typeof(v_element->'name'), 'null') <> 'string' then
      return jsonb_build_object(
        'ok', false,
        'code', 'INVALID_FOLDER_NAME',
        'message', format('Folder %s needs a name.', v_index)
      );
    end if;
    v_folder_name := btrim(v_element->>'name');
    if char_length(v_folder_name) = 0
      or char_length(v_folder_name) > c_max_folder_name
      or strpos(v_folder_name, '/') > 0
      or strpos(v_folder_name, E'\\') > 0 then
      return jsonb_build_object(
        'ok', false,
        'code', 'INVALID_FOLDER_NAME',
        'message', format(
          'Folder %s: a name must be 1 to %s characters, without "/" or "\".',
          v_index,
          c_max_folder_name
        )
      );
    end if;

    v_seen_keys := v_seen_keys || jsonb_build_object(v_key, true);
    v_nodes := v_nodes || jsonb_build_array(
      jsonb_build_object(
        'key', v_key,
        'parentKey', v_parent_key,
        'name', v_folder_name,
        'ord', v_index
      )
    );
    v_node_count := v_node_count + 1;
  end loop;

  -- Every parentKey must name a folder in this request. A key from anywhere
  -- else (another room, another request, an existing folder id) is refused.
  select n->>'ord'
  into v_key
  from jsonb_array_elements(v_nodes) n
  where n->>'parentKey' is not null
    and not (v_seen_keys ? (n->>'parentKey'))
  order by (n->>'ord')::bigint
  limit 1;
  if v_key is not null then
    return jsonb_build_object(
      'ok', false,
      'code', 'UNKNOWN_PARENT',
      'message', format('Folder %s names a parent that is not in this request.', v_key)
    );
  end if;

  -- Siblings may not share a name (case-insensitive).
  select n->>'ord'
  into v_key
  from (
    select
      n,
      count(*) over (
        partition by n->>'parentKey', lower(n->>'name')
      ) as same_name
    from jsonb_array_elements(v_nodes) n
  ) s
  where s.same_name > 1
  order by (n->>'ord')::bigint
  limit 1;
  if v_key is not null then
    return jsonb_build_object(
      'ok', false,
      'code', 'DUPLICATE_NAME',
      'message', format('Folder %s has the same name as another folder in the same place.', v_key)
    );
  end if;

  -- Depth from the top: a top-level folder is depth 1. The walk starts only
  -- from top-level folders, so a folder inside a cycle is never reached.
  -- It stops one level past the limit, which is enough to see "too deep".
  with recursive nodes as (
    select
      n->>'key' as folder_key,
      n->>'parentKey' as parent_key,
      n->>'name' as folder_name,
      (n->>'ord')::bigint as ord
    from jsonb_array_elements(v_nodes) n
  ),
  tree as (
    select folder_key, parent_key, folder_name, ord, 1 as lvl
    from nodes
    where parent_key is null
    union all
    select n.folder_key, n.parent_key, n.folder_name, n.ord, t.lvl + 1
    from nodes n
    join tree t on n.parent_key = t.folder_key
    where t.lvl <= c_max_depth
  ),
  planned as (
    select t.*, gen_random_uuid() as folder_id
    from tree t
  )
  select
    count(*)::integer,
    coalesce(max(lvl), 0),
    coalesce(
      jsonb_agg(
        jsonb_build_object(
          'key', folder_key,
          'parentKey', parent_key,
          'name', folder_name,
          'ord', ord,
          'depth', lvl,
          'id', folder_id
        )
        order by lvl, ord
      ),
      '[]'::jsonb
    ),
    coalesce(jsonb_object_agg(folder_key, folder_id), '{}'::jsonb)
  into v_reached, v_deepest, v_plan, v_folder_ids
  from planned;

  if v_deepest > c_max_depth then
    return jsonb_build_object(
      'ok', false,
      'code', 'TOO_DEEP',
      'message', format('Folders can be nested at most %s levels deep.', c_max_depth)
    );
  end if;

  if v_reached <> v_node_count then
    return jsonb_build_object(
      'ok', false,
      'code', 'TREE_CYCLE',
      'message', 'Some folders are their own ancestors.'
    );
  end if;

  -- Claim the request key. A concurrent request with the same key waits
  -- here until the first one commits or rolls back.
  v_fingerprint := md5(
    jsonb_build_object(
      'name', v_name,
      'description', v_description,
      'folders', v_nodes
    )::text
  );

  insert into public.data_room_create_requests (
    workspace_id,
    actor_user_id,
    request_key,
    request_fingerprint
  )
  values (p_workspace_id, v_user_id, p_request_key, v_fingerprint)
  on conflict (workspace_id, actor_user_id, request_key) do nothing;
  get diagnostics v_claimed = row_count;

  if v_claimed = 0 then
    select *
    into v_existing
    from public.data_room_create_requests r
    where r.workspace_id = p_workspace_id
      and r.actor_user_id = v_user_id
      and r.request_key = p_request_key;

    if v_existing.request_fingerprint is distinct from v_fingerprint then
      return jsonb_build_object(
        'ok', false,
        'code', 'REQUEST_KEY_REUSED',
        'message', 'This request key was already used for a different room.'
      );
    end if;

    if v_existing.data_room_id is null then
      return jsonb_build_object(
        'ok', false,
        'code', 'ROOM_DELETED',
        'message', 'The room created by this request has since been deleted.'
      );
    end if;

    return public.data_room_tree_result(
      v_existing.data_room_id,
      v_existing.folder_keys,
      true
    );
  end if;

  -- Explicit audit actor for every row written below (room, folders and the
  -- creator's room membership). Restored afterwards.
  v_previous_actor := current_setting('dockosha.audit_actor', true);
  perform public.set_audit_actor(p_actor);

  insert into public.data_rooms (workspace_id, name, description, created_by)
  values (p_workspace_id, v_name, v_description, v_user_id)
  returning id into v_room_id;

  -- One statement per level, so each parent exists before its children.
  for v_depth in 1..v_deepest loop
    insert into public.folders (
      id,
      workspace_id,
      data_room_id,
      parent_folder_id,
      name,
      created_by
    )
    select
      (p->>'id')::uuid,
      p_workspace_id,
      v_room_id,
      case
        when p->>'parentKey' is null then null
        else (v_folder_ids->>(p->>'parentKey'))::uuid
      end,
      p->>'name',
      v_user_id
    from jsonb_array_elements(v_plan) p
    where (p->>'depth')::integer = v_depth
    order by (p->>'ord')::bigint;
  end loop;

  update public.data_room_create_requests r
  set data_room_id = v_room_id,
      folder_keys = v_folder_ids
  where r.workspace_id = p_workspace_id
    and r.actor_user_id = v_user_id
    and r.request_key = p_request_key;

  perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);

  return public.data_room_tree_result(v_room_id, v_folder_ids, false);
end;
$$;

comment on function public.create_data_room_with_tree(uuid, jsonb, text, text, text, jsonb) is
  'Creates a data room and its folder tree in one transaction for an explicit member actor, after checking that member''s right to create rooms. A repeated request key returns the first room. Service role only.';

-- ------------------------------------------------------------
-- 4) Execute lockdown: service role only.
-- ------------------------------------------------------------

alter function public.create_data_room_with_tree(uuid, jsonb, text, text, text, jsonb) owner to postgres;
alter function public.data_room_tree_result(uuid, jsonb, boolean) owner to postgres;

revoke all on function public.create_data_room_with_tree(uuid, jsonb, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.create_data_room_with_tree(uuid, jsonb, text, text, text, jsonb)
  to service_role;

revoke all on function public.data_room_tree_result(uuid, jsonb, boolean)
  from public, anon, authenticated;
grant execute on function public.data_room_tree_result(uuid, jsonb, boolean)
  to service_role;
