-- Pre-AI, item 2: server-side folder and document writes for an explicit
-- caller.
--
-- Additive only: new functions, nothing existing is changed. The app's own
-- folder and document routes, the browser's folder inserts and the session
-- path of /api/documents/finish-upload keep working exactly as before.
--
-- Why: an API key or a delegated grant has no session, so row-level security
-- and the auth.uid() helpers cannot judge it (plan v1, finding 2). Each write
-- below is one security-definer function, service role only, that takes the
-- member whose rights apply (p_user_id) and the audit actor (p_actor, the
-- jsonb of set_audit_actor: member, key:<id> or grant:<id>), and in one
-- transaction:
--   1. checks the actor and the user's current rights with the item 1
--      helpers (user_can_edit_workspace_documents, user_can_edit_data_room),
--   2. validates (same workspace; same room or both outside rooms; no folder
--      moved into itself or below itself; sibling names as the app enforces
--      them; no change while a document is still processing),
--   3. writes, with set_audit_actor in the same transaction,
--   4. writes the audit rows the Core trigger leaves out (see below).
--
-- Functions:
--   create_folder_for_caller(p_user_id, p_actor, p_workspace_id, p_data_room_id, p_parent_folder_id, p_name)
--   rename_folder_for_caller(p_user_id, p_actor, p_workspace_id, p_folder_id, p_name)
--   move_folder_for_caller(p_user_id, p_actor, p_workspace_id, p_folder_id, p_parent_folder_id)
--   rename_document_for_caller(p_user_id, p_actor, p_workspace_id, p_document_id, p_name)
--   move_document_for_caller(p_user_id, p_actor, p_workspace_id, p_document_id, p_folder_id)
--   insert_uploaded_document_for_caller(p_user_id, p_actor, p_workspace_id, p_data_room_id,
--     p_folder_id, p_title, p_file_type, p_storage_path, p_size_bytes, p_num_pages,
--     p_conversion_status)
-- TypeScript callers: src/modules/documents/server/organize.ts and
-- src/modules/documents/server/finishUpload.ts.
--
-- Answers: { ok: true, ... } or { ok: false, code, message }. An expected
-- refusal is returned before anything is written, so the row stays exactly as
-- it was. Any other error raises and rolls the whole call back.
--
-- Rules, taken from the app:
-- - Folder names (/api/folders/rename): trimmed, 1 to 120 characters, no "/"
--   or "\". Siblings may not share a name, ignoring case and surrounding
--   spaces (decideFolderMove; the folders_unique_name_ci index enforces the
--   case-insensitive part in the database).
-- - Document names (/api/documents/rename): the base name is trimmed, 1 to
--   200 characters, without "..", "/" or "\"; the file type's extension is
--   kept (a trailing ".<ext>" in the input is dropped and added back once).
--   Siblings may not share a title, ignoring case and surrounding spaces
--   (findSiblingTitleConflict). There is no unique index on document titles,
--   so these functions serialise their own title checks per destination
--   folder with a transaction advisory lock.
-- - A document whose conversion is pending or in progress is not renamed or
--   moved (isDocumentMetadataMutationBlocked).
-- - A folder or a document moves only inside its own scope: the same room,
--   or the workspace's documents outside every room. A destination in another
--   room or another workspace answers NOT_FOUND, as the app's routes do, so
--   an id from elsewhere reveals nothing.
-- - Folder moves never go into the folder itself or below it. Moves in one
--   scope are serialised with a transaction advisory lock, so two moves
--   cannot build a cycle together.
-- - The deletion-claim fence (20260711124328_document_deletion_claim_fence.sql)
--   still applies through its triggers on folders and documents. Its error
--   (P0006) is answered as DELETION_IN_PROGRESS with nothing written.
--
-- Room page counts. The room's folder and file counts are computed from the
-- documents and folders rows that carry the room's data_room_id
-- (DocumentsClient.tsx, folderDocCountById), and that list shows one document
-- per (folder, title ignoring case). These functions keep every document and
-- folder in its room, keep each document's folder in the same room, and
-- refuse a second document with the same title in one folder, so the counts
-- stay right.
--
-- Audit. With the explicit actor set, the Core trigger
-- (record_audit_event_from_trigger, 20261218100100_audit_actor.sql) writes the
-- rows it already writes, now naming the actor: document uploads and title
-- changes, room folder creation and renames. It writes nothing for document
-- moves, folder moves, or folders outside rooms
-- (20261218100100_audit_actor.sql, allowlist). These functions write those
-- rows themselves, in the trigger's format: event_type insert/update,
-- resource_type the table, metadata { table, operation, new, old } with the
-- row snapshots (null keys stripped, as the trigger does), plus
-- "change": "move" on move rows. The audit screen's listing rules
-- (audit_event_is_listed, 20261218100200_audit_log_paging.sql) are not
-- changed: those rows are recorded with their actor, and the screen lists
-- them only where its existing rules already would.

-- ------------------------------------------------------------
-- 1) Private helpers
-- ------------------------------------------------------------

-- The actor of a caller: a member naming the caller's own user, a key
-- (key:<id>) or a delegated grant (grant:<id>). Same rules as
-- serviceCallerSchema in src/server/serviceCaller.ts.
create or replace function public.organize_actor_is_valid(
  p_user_id uuid,
  p_actor jsonb
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    p_user_id is not null
    and p_actor is not null
    and jsonb_typeof(p_actor) = 'object'
    and case p_actor->>'type'
      when 'member' then
        coalesce(jsonb_typeof(p_actor->'userId'), 'null') = 'string'
        and lower(p_actor->>'userId') = p_user_id::text
      when 'key' then
        coalesce(jsonb_typeof(p_actor->'ref'), 'null') = 'string'
        and (p_actor->>'ref') ~ '^key:[A-Za-z0-9][A-Za-z0-9._-]{0,195}$'
      when 'agent' then
        coalesce(jsonb_typeof(p_actor->'ref'), 'null') = 'string'
        and (p_actor->>'ref') ~ '^grant:[A-Za-z0-9][A-Za-z0-9._-]{0,193}$'
      else false
    end,
    false
  );
$$;

-- Edit right on a scope: the workspace's documents outside rooms, or one room
-- of this workspace.
create or replace function public.organize_user_can_edit_scope(
  p_user_id uuid,
  p_workspace_id uuid,
  p_data_room_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    case
      when p_data_room_id is null then
        public.user_can_edit_workspace_documents(p_user_id, p_workspace_id)
      else
        exists (
          select 1
          from public.data_rooms dr
          where dr.id = p_data_room_id
            and dr.workspace_id = p_workspace_id
        )
        and public.user_can_edit_data_room(p_user_id, p_data_room_id)
    end,
    false
  );
$$;

create or replace function public.organize_refusal(
  p_code text,
  p_message text
)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object('ok', false, 'code', p_code, 'message', p_message);
$$;

create or replace function public.organize_folder_json(p_folder public.folders)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_folder.id,
    'workspace_id', p_folder.workspace_id,
    'data_room_id', p_folder.data_room_id,
    'parent_folder_id', p_folder.parent_folder_id,
    'name', p_folder.name,
    'created_by', p_folder.created_by,
    'created_at', p_folder.created_at
  );
$$;

-- Never the storage paths: a caller reads content through the content
-- service, not through object keys.
create or replace function public.organize_document_json(p_document public.documents)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_document.id,
    'workspace_id', p_document.workspace_id,
    'data_room_id', p_document.data_room_id,
    'folder_id', p_document.folder_id,
    'title', p_document.title,
    'file_type', p_document.file_type,
    'size_bytes', p_document.size_bytes,
    'num_pages', p_document.num_pages,
    'conversion_status', p_document.conversion_status,
    'created_by', p_document.created_by,
    'created_at', p_document.created_at,
    'updated_at', p_document.updated_at
  );
$$;

-- One audit row in the trigger's format, for a change the trigger does not
-- record. The actor columns follow record_audit_event_from_trigger for an
-- explicit actor without a session: a member gets their user id, name and
-- email (or "unknown" when the user no longer exists); a key or agent gets
-- its reference and never a user id.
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

-- Serialises title checks and writes into one folder (or a scope's top level).
create or replace function public.organize_lock_document_titles(
  p_workspace_id uuid,
  p_data_room_id uuid,
  p_folder_id uuid
)
returns void
language sql
volatile
set search_path = ''
as $$
  select pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'organize-document-titles:'
        || p_workspace_id::text
        || ':'
        || coalesce(p_data_room_id::text, 'workspace')
        || ':'
        || coalesce(p_folder_id::text, 'root'),
      0
    )
  );
$$;

-- Serialises folder moves in one scope, so two moves cannot form a cycle.
create or replace function public.organize_lock_folder_tree(
  p_workspace_id uuid,
  p_data_room_id uuid
)
returns void
language sql
volatile
set search_path = ''
as $$
  select pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'organize-folder-tree:'
        || p_workspace_id::text
        || ':'
        || coalesce(p_data_room_id::text, 'workspace'),
      0
    )
  );
$$;

-- Same rule as /api/folders/rename. Null when the name is not valid.
create or replace function public.organize_folder_name(p_name text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when v.name is null then null
    when char_length(v.name) between 1 and 120
      and strpos(v.name, '/') = 0
      and strpos(v.name, E'\\') = 0
      then v.name
    else null
  end
  from (select btrim(p_name) as name) v;
$$;

-- ------------------------------------------------------------
-- 2) Folders
-- ------------------------------------------------------------

create or replace function public.create_folder_for_caller(
  p_user_id uuid,
  p_actor jsonb,
  p_workspace_id uuid,
  p_data_room_id uuid,
  p_parent_folder_id uuid,
  p_name text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name text;
  v_folder public.folders%rowtype;
  v_previous_actor text;
begin
  if not public.organize_actor_is_valid(p_user_id, p_actor) or p_workspace_id is null then
    return public.organize_refusal('INVALID_CALLER', 'The caller is not valid.');
  end if;

  if p_data_room_id is not null and not exists (
    select 1
    from public.data_rooms dr
    where dr.id = p_data_room_id
      and dr.workspace_id = p_workspace_id
  ) then
    return public.organize_refusal('NOT_FOUND', 'Data room not found');
  end if;

  if not public.organize_user_can_edit_scope(p_user_id, p_workspace_id, p_data_room_id) then
    return public.organize_refusal('FORBIDDEN', 'You cannot edit documents here.');
  end if;

  v_name := public.organize_folder_name(p_name);
  if v_name is null then
    return public.organize_refusal(
      'INVALID_NAME',
      'A folder name must be 1 to 120 characters, without "/" or "\".'
    );
  end if;

  if p_parent_folder_id is not null then
    perform 1
    from public.folders f
    where f.id = p_parent_folder_id
      and f.workspace_id = p_workspace_id
      and f.data_room_id is not distinct from p_data_room_id
    for share;
    if not found then
      return public.organize_refusal('NOT_FOUND', 'Parent folder not found');
    end if;
  end if;

  if exists (
    select 1
    from public.folders f
    where f.workspace_id = p_workspace_id
      and f.data_room_id is not distinct from p_data_room_id
      and f.parent_folder_id is not distinct from p_parent_folder_id
      and lower(btrim(f.name)) = lower(v_name)
  ) then
    return public.organize_refusal(
      'FOLDER_NAME_TAKEN',
      'A folder with this name already exists in this location.'
    );
  end if;

  v_previous_actor := current_setting('dockosha.audit_actor', true);
  begin
    perform public.set_audit_actor(p_actor);

    insert into public.folders (
      workspace_id,
      data_room_id,
      parent_folder_id,
      name,
      created_by
    )
    values (
      p_workspace_id,
      p_data_room_id,
      p_parent_folder_id,
      v_name,
      p_user_id
    )
    returning * into v_folder;

    -- The trigger records room folders only.
    if v_folder.data_room_id is null then
      perform public.organize_record_audit_event(
        p_actor, p_workspace_id, 'insert', 'folders', null,
        v_folder.id, null, null, null, to_jsonb(v_folder)
      );
    end if;

    perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);
  exception
    when unique_violation then
      return public.organize_refusal(
        'FOLDER_NAME_TAKEN',
        'A folder with this name already exists in this location.'
      );
    when foreign_key_violation then
      return public.organize_refusal('NOT_FOUND', 'Parent folder not found');
    when sqlstate 'P0006' then
      return public.organize_refusal(
        'DELETION_IN_PROGRESS',
        'This location is being deleted. Try again later.'
      );
  end;

  return jsonb_build_object(
    'ok', true,
    'changed', true,
    'folder', public.organize_folder_json(v_folder)
  );
end;
$$;

comment on function public.create_folder_for_caller(uuid, jsonb, uuid, uuid, uuid, text) is
  'Creates a folder in a room or among workspace documents for an explicit caller, after checking that user''s edit right; records the audit actor. Service role only.';

create or replace function public.rename_folder_for_caller(
  p_user_id uuid,
  p_actor jsonb,
  p_workspace_id uuid,
  p_folder_id uuid,
  p_name text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name text;
  v_old public.folders%rowtype;
  v_new public.folders%rowtype;
  v_previous_actor text;
begin
  if not public.organize_actor_is_valid(p_user_id, p_actor) or p_workspace_id is null then
    return public.organize_refusal('INVALID_CALLER', 'The caller is not valid.');
  end if;

  select * into v_old
  from public.folders f
  where f.id = p_folder_id
    and f.workspace_id = p_workspace_id
  for update;
  if not found then
    return public.organize_refusal('NOT_FOUND', 'Folder not found');
  end if;

  if not public.organize_user_can_edit_scope(p_user_id, p_workspace_id, v_old.data_room_id) then
    return public.organize_refusal('FORBIDDEN', 'You cannot edit documents here.');
  end if;

  v_name := public.organize_folder_name(p_name);
  if v_name is null then
    return public.organize_refusal(
      'INVALID_NAME',
      'A folder name must be 1 to 120 characters, without "/" or "\".'
    );
  end if;

  if v_old.name = v_name then
    return jsonb_build_object(
      'ok', true,
      'changed', false,
      'folder', public.organize_folder_json(v_old)
    );
  end if;

  if exists (
    select 1
    from public.folders f
    where f.workspace_id = v_old.workspace_id
      and f.data_room_id is not distinct from v_old.data_room_id
      and f.parent_folder_id is not distinct from v_old.parent_folder_id
      and f.id <> v_old.id
      and lower(btrim(f.name)) = lower(v_name)
  ) then
    return public.organize_refusal(
      'FOLDER_NAME_TAKEN',
      'A folder with this name already exists in this location.'
    );
  end if;

  v_previous_actor := current_setting('dockosha.audit_actor', true);
  begin
    perform public.set_audit_actor(p_actor);

    update public.folders f
    set name = v_name
    where f.id = v_old.id
    returning * into v_new;

    -- The trigger records renames of room folders only.
    if v_new.data_room_id is null then
      perform public.organize_record_audit_event(
        p_actor, p_workspace_id, 'update', 'folders', null,
        v_new.id, null, null, to_jsonb(v_old), to_jsonb(v_new)
      );
    end if;

    perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);
  exception
    when unique_violation then
      return public.organize_refusal(
        'FOLDER_NAME_TAKEN',
        'A folder with this name already exists in this location.'
      );
    when sqlstate 'P0006' then
      return public.organize_refusal(
        'DELETION_IN_PROGRESS',
        'This folder is being deleted. Try again later.'
      );
  end;

  return jsonb_build_object(
    'ok', true,
    'changed', true,
    'folder', public.organize_folder_json(v_new)
  );
end;
$$;

comment on function public.rename_folder_for_caller(uuid, jsonb, uuid, uuid, text) is
  'Renames a folder for an explicit caller, after checking that user''s edit right and the sibling names; records the audit actor. Service role only.';

create or replace function public.move_folder_for_caller(
  p_user_id uuid,
  p_actor jsonb,
  p_workspace_id uuid,
  p_folder_id uuid,
  p_parent_folder_id uuid
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_room_id uuid;
  v_old public.folders%rowtype;
  v_new public.folders%rowtype;
  v_destination public.folders%rowtype;
  v_previous_actor text;
begin
  if not public.organize_actor_is_valid(p_user_id, p_actor) or p_workspace_id is null then
    return public.organize_refusal('INVALID_CALLER', 'The caller is not valid.');
  end if;

  -- A folder never changes scope, so its room can be read before the lock.
  select f.data_room_id into v_room_id
  from public.folders f
  where f.id = p_folder_id
    and f.workspace_id = p_workspace_id;
  if not found then
    return public.organize_refusal('NOT_FOUND', 'Folder not found');
  end if;

  perform public.organize_lock_folder_tree(p_workspace_id, v_room_id);

  select * into v_old
  from public.folders f
  where f.id = p_folder_id
    and f.workspace_id = p_workspace_id
  for update;
  if not found then
    return public.organize_refusal('NOT_FOUND', 'Folder not found');
  end if;

  if not public.organize_user_can_edit_scope(p_user_id, p_workspace_id, v_old.data_room_id) then
    return public.organize_refusal('FORBIDDEN', 'You cannot edit documents here.');
  end if;

  if v_old.parent_folder_id is not distinct from p_parent_folder_id then
    return jsonb_build_object(
      'ok', true,
      'changed', false,
      'folder', public.organize_folder_json(v_old)
    );
  end if;

  if p_parent_folder_id = v_old.id then
    return public.organize_refusal('INVALID_MOVE', 'Cannot move a folder into itself.');
  end if;

  if p_parent_folder_id is not null then
    select * into v_destination
    from public.folders f
    where f.id = p_parent_folder_id
      and f.workspace_id = p_workspace_id
    for share;
    -- Another workspace, or another room of this one: not a destination.
    if not found or v_destination.data_room_id is distinct from v_old.data_room_id then
      return public.organize_refusal('NOT_FOUND', 'Destination folder not found');
    end if;

    -- The destination may not be the folder or below it: walk up from the
    -- destination. UNION stops even on a damaged tree that already loops.
    if exists (
      with recursive ancestors(id, parent_folder_id) as (
        select f.id, f.parent_folder_id
        from public.folders f
        where f.id = v_destination.id
        union
        select f.id, f.parent_folder_id
        from public.folders f
        join ancestors a on f.id = a.parent_folder_id
        where f.workspace_id = p_workspace_id
          and f.data_room_id is not distinct from v_old.data_room_id
      )
      select 1 from ancestors where ancestors.id = v_old.id
    ) then
      return public.organize_refusal('INVALID_MOVE', 'Cannot move a folder into itself.');
    end if;
  end if;

  if exists (
    select 1
    from public.folders f
    where f.workspace_id = v_old.workspace_id
      and f.data_room_id is not distinct from v_old.data_room_id
      and f.parent_folder_id is not distinct from p_parent_folder_id
      and f.id <> v_old.id
      and lower(btrim(f.name)) = lower(btrim(v_old.name))
  ) then
    return public.organize_refusal(
      'FOLDER_NAME_TAKEN',
      'A folder with this name already exists in this location.'
    );
  end if;

  v_previous_actor := current_setting('dockosha.audit_actor', true);
  begin
    perform public.set_audit_actor(p_actor);

    update public.folders f
    set parent_folder_id = p_parent_folder_id
    where f.id = v_old.id
    returning * into v_new;

    -- The trigger records no moves.
    perform public.organize_record_audit_event(
      p_actor, p_workspace_id, 'update', 'folders', 'move',
      v_new.id, v_new.data_room_id, null, to_jsonb(v_old), to_jsonb(v_new)
    );

    perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);
  exception
    when unique_violation then
      return public.organize_refusal(
        'FOLDER_NAME_TAKEN',
        'A folder with this name already exists in this location.'
      );
    when foreign_key_violation then
      return public.organize_refusal('NOT_FOUND', 'Destination folder not found');
    when sqlstate 'P0006' then
      return public.organize_refusal(
        'DELETION_IN_PROGRESS',
        'This folder or its destination is being deleted. Try again later.'
      );
  end;

  return jsonb_build_object(
    'ok', true,
    'changed', true,
    'folder', public.organize_folder_json(v_new)
  );
end;
$$;

comment on function public.move_folder_for_caller(uuid, jsonb, uuid, uuid, uuid) is
  'Moves a folder within its room (or within workspace documents) for an explicit caller: never into itself or below itself, never next to a folder of the same name; records the audit actor and an audit row for the move. Service role only.';

-- ------------------------------------------------------------
-- 3) Documents
-- ------------------------------------------------------------

create or replace function public.rename_document_for_caller(
  p_user_id uuid,
  p_actor jsonb,
  p_workspace_id uuid,
  p_document_id uuid,
  p_name text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_old public.documents%rowtype;
  v_new public.documents%rowtype;
  v_extension text;
  v_base text;
  v_title text;
  v_previous_actor text;
begin
  if not public.organize_actor_is_valid(p_user_id, p_actor) or p_workspace_id is null then
    return public.organize_refusal('INVALID_CALLER', 'The caller is not valid.');
  end if;

  select * into v_old
  from public.documents d
  where d.id = p_document_id
    and d.workspace_id = p_workspace_id
  for update;
  if not found then
    return public.organize_refusal('NOT_FOUND', 'Document not found');
  end if;

  if not public.organize_user_can_edit_scope(p_user_id, p_workspace_id, v_old.data_room_id) then
    return public.organize_refusal('FORBIDDEN', 'You cannot edit documents here.');
  end if;

  if v_old.conversion_status in ('pending', 'in_progress') then
    return public.organize_refusal(
      'DOCUMENT_PROCESSING',
      'This document is still processing. Please try again shortly.'
    );
  end if;

  v_extension := lower(btrim(coalesce(v_old.file_type, '')));
  if v_extension = '' then
    return public.organize_refusal('INVALID_DOCUMENT_TYPE', 'Invalid document type');
  end if;

  -- Same as SafeBaseNameSchema and normalizeBaseName in /api/documents/rename.
  v_base := btrim(coalesce(p_name, ''));
  if char_length(v_base) not between 1 and 200
    or strpos(v_base, '..') > 0
    or strpos(v_base, '/') > 0
    or strpos(v_base, E'\\') > 0 then
    return public.organize_refusal('INVALID_NAME', 'Invalid name');
  end if;
  if right(lower(v_base), char_length(v_extension) + 1) = '.' || v_extension then
    v_base := btrim(left(v_base, char_length(v_base) - char_length(v_extension) - 1));
  end if;
  if v_base = '' then
    return public.organize_refusal('INVALID_NAME', 'Invalid name');
  end if;
  v_title := v_base || '.' || v_extension;

  if v_old.title = v_title then
    return jsonb_build_object(
      'ok', true,
      'changed', false,
      'document', public.organize_document_json(v_old)
    );
  end if;

  perform public.organize_lock_document_titles(
    v_old.workspace_id, v_old.data_room_id, v_old.folder_id
  );

  if exists (
    select 1
    from public.documents d
    where d.workspace_id = v_old.workspace_id
      and d.data_room_id is not distinct from v_old.data_room_id
      and d.folder_id is not distinct from v_old.folder_id
      and d.id <> v_old.id
      and lower(btrim(d.title)) = lower(v_title)
  ) then
    return public.organize_refusal(
      'DOCUMENT_NAME_TAKEN',
      'A file with this name already exists in this folder.'
    );
  end if;

  v_previous_actor := current_setting('dockosha.audit_actor', true);
  begin
    perform public.set_audit_actor(p_actor);

    -- The trigger records the title change with the actor.
    update public.documents d
    set title = v_title
    where d.id = v_old.id
    returning * into v_new;

    perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);
  exception
    when unique_violation then
      return public.organize_refusal(
        'DOCUMENT_NAME_TAKEN',
        'A file with this name already exists in this folder.'
      );
    when sqlstate 'P0006' then
      return public.organize_refusal(
        'DELETION_IN_PROGRESS',
        'This document is being deleted. Try again later.'
      );
  end;

  return jsonb_build_object(
    'ok', true,
    'changed', true,
    'document', public.organize_document_json(v_new)
  );
end;
$$;

comment on function public.rename_document_for_caller(uuid, jsonb, uuid, uuid, text) is
  'Renames a document (keeping its extension) for an explicit caller, after checking that user''s edit right and the sibling titles; records the audit actor. Service role only.';

create or replace function public.move_document_for_caller(
  p_user_id uuid,
  p_actor jsonb,
  p_workspace_id uuid,
  p_document_id uuid,
  p_folder_id uuid
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_old public.documents%rowtype;
  v_new public.documents%rowtype;
  v_destination public.folders%rowtype;
  v_previous_actor text;
begin
  if not public.organize_actor_is_valid(p_user_id, p_actor) or p_workspace_id is null then
    return public.organize_refusal('INVALID_CALLER', 'The caller is not valid.');
  end if;

  select * into v_old
  from public.documents d
  where d.id = p_document_id
    and d.workspace_id = p_workspace_id
  for update;
  if not found then
    return public.organize_refusal('NOT_FOUND', 'Document not found');
  end if;

  if not public.organize_user_can_edit_scope(p_user_id, p_workspace_id, v_old.data_room_id) then
    return public.organize_refusal('FORBIDDEN', 'You cannot edit documents here.');
  end if;

  if v_old.conversion_status in ('pending', 'in_progress') then
    return public.organize_refusal(
      'DOCUMENT_PROCESSING',
      'This document is still processing. Please try again shortly.'
    );
  end if;

  if v_old.folder_id is not distinct from p_folder_id then
    return jsonb_build_object(
      'ok', true,
      'changed', false,
      'document', public.organize_document_json(v_old)
    );
  end if;

  if p_folder_id is not null then
    select * into v_destination
    from public.folders f
    where f.id = p_folder_id
      and f.workspace_id = p_workspace_id
    for share;
    -- Another workspace, or another room of this one: not a destination.
    if not found or v_destination.data_room_id is distinct from v_old.data_room_id then
      return public.organize_refusal('NOT_FOUND', 'Destination folder not found');
    end if;
  end if;

  perform public.organize_lock_document_titles(
    v_old.workspace_id, v_old.data_room_id, p_folder_id
  );

  if exists (
    select 1
    from public.documents d
    where d.workspace_id = v_old.workspace_id
      and d.data_room_id is not distinct from v_old.data_room_id
      and d.folder_id is not distinct from p_folder_id
      and d.id <> v_old.id
      and lower(btrim(d.title)) = lower(btrim(v_old.title))
  ) then
    return public.organize_refusal(
      'DOCUMENT_NAME_TAKEN',
      'A file with this name already exists in the destination folder.'
    );
  end if;

  v_previous_actor := current_setting('dockosha.audit_actor', true);
  begin
    perform public.set_audit_actor(p_actor);

    update public.documents d
    set folder_id = p_folder_id
    where d.id = v_old.id
    returning * into v_new;

    -- The trigger records no moves.
    perform public.organize_record_audit_event(
      p_actor, p_workspace_id, 'update', 'documents', 'move',
      v_new.id, v_new.data_room_id, v_new.id, to_jsonb(v_old), to_jsonb(v_new)
    );

    perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);
  exception
    when unique_violation then
      return public.organize_refusal(
        'DOCUMENT_NAME_TAKEN',
        'A file with this name already exists in the destination folder.'
      );
    when foreign_key_violation then
      return public.organize_refusal('NOT_FOUND', 'Destination folder not found');
    when sqlstate 'P0006' then
      return public.organize_refusal(
        'DELETION_IN_PROGRESS',
        'This document or its destination is being deleted. Try again later.'
      );
  end;

  return jsonb_build_object(
    'ok', true,
    'changed', true,
    'document', public.organize_document_json(v_new)
  );
end;
$$;

comment on function public.move_document_for_caller(uuid, jsonb, uuid, uuid, uuid) is
  'Moves a document within its room (or within workspace documents) for an explicit caller, after checking that user''s edit right and the destination titles; records the audit actor and an audit row for the move. Service role only.';

-- ------------------------------------------------------------
-- 4) Recording an uploaded document
--
-- The finishing service (finishDocumentUpload with a caller) has already
-- verified the signed upload intent, the stored object, its real type and
-- the plan limits. This function checks the user's edit right and the
-- destination again, refuses a second document with the same title in the
-- folder, and records the document under the actor. Repeating it for the
-- same storage path returns the document recorded first (replayed true), so
-- a repeated completion creates one document.
-- ------------------------------------------------------------

create or replace function public.insert_uploaded_document_for_caller(
  p_user_id uuid,
  p_actor jsonb,
  p_workspace_id uuid,
  p_data_room_id uuid,
  p_folder_id uuid,
  p_title text,
  p_file_type text,
  p_storage_path text,
  p_size_bytes bigint,
  p_num_pages integer,
  p_conversion_status text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_title text;
  v_file_type text;
  v_prefix text;
  v_existing public.documents%rowtype;
  v_document public.documents%rowtype;
  v_previous_actor text;
begin
  if not public.organize_actor_is_valid(p_user_id, p_actor) or p_workspace_id is null then
    return public.organize_refusal('INVALID_CALLER', 'The caller is not valid.');
  end if;

  if p_data_room_id is not null and not exists (
    select 1
    from public.data_rooms dr
    where dr.id = p_data_room_id
      and dr.workspace_id = p_workspace_id
  ) then
    return public.organize_refusal('NOT_FOUND', 'Data room not found');
  end if;

  if not public.organize_user_can_edit_scope(p_user_id, p_workspace_id, p_data_room_id) then
    return public.organize_refusal('FORBIDDEN', 'You cannot edit documents here.');
  end if;

  -- The storage path must lie in this destination (buildStoragePath).
  v_prefix := 'workspaces/' || p_workspace_id::text || '/'
    || case
      when p_data_room_id is null then ''
      else 'data-rooms/' || p_data_room_id::text || '/'
    end
    || 'folders/' || coalesce(p_folder_id::text, 'root') || '/';
  if p_storage_path is null
    or char_length(p_storage_path) > 2048
    or left(p_storage_path, char_length(v_prefix)) <> v_prefix
    or char_length(p_storage_path) = char_length(v_prefix)
    or strpos(substr(p_storage_path, char_length(v_prefix) + 1), '/') > 0
    or strpos(p_storage_path, '..') > 0 then
    return public.organize_refusal('INVALID_INPUT', 'The storage path does not match the destination.');
  end if;

  v_title := btrim(coalesce(p_title, ''));
  v_file_type := lower(btrim(coalesce(p_file_type, '')));
  if char_length(v_title) not between 1 and 255
    or v_file_type !~ '^[a-z0-9]{1,16}$'
    or p_size_bytes is null
    or p_size_bytes <= 0
    or (p_num_pages is not null and p_num_pages <= 0)
    or p_conversion_status is null
    or p_conversion_status not in ('pending', 'completed') then
    return public.organize_refusal('INVALID_INPUT', 'Invalid document.');
  end if;

  -- One document per stored object.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('organize-upload:' || p_storage_path, 0)
  );

  select * into v_existing
  from public.documents d
  where d.workspace_id = p_workspace_id
    and d.storage_path = p_storage_path
  order by d.created_at, d.id
  limit 1;
  if found then
    return jsonb_build_object(
      'ok', true,
      'replayed', true,
      'document', public.organize_document_json(v_existing)
    );
  end if;

  if p_folder_id is not null then
    perform 1
    from public.folders f
    where f.id = p_folder_id
      and f.workspace_id = p_workspace_id
      and f.data_room_id is not distinct from p_data_room_id
    for share;
    if not found then
      return public.organize_refusal(
        'NOT_FOUND',
        'The destination folder no longer exists in this workspace'
      );
    end if;
  end if;

  perform public.organize_lock_document_titles(p_workspace_id, p_data_room_id, p_folder_id);

  if exists (
    select 1
    from public.documents d
    where d.workspace_id = p_workspace_id
      and d.data_room_id is not distinct from p_data_room_id
      and d.folder_id is not distinct from p_folder_id
      and lower(btrim(d.title)) = lower(v_title)
  ) then
    return public.organize_refusal(
      'DOCUMENT_NAME_TAKEN',
      'A document with this name already exists in this location.'
    );
  end if;

  v_previous_actor := current_setting('dockosha.audit_actor', true);
  begin
    perform public.set_audit_actor(p_actor);

    -- The trigger records the upload with the actor.
    insert into public.documents (
      workspace_id,
      folder_id,
      data_room_id,
      title,
      file_type,
      storage_path,
      converted_storage_path,
      conversion_claim_id,
      size_bytes,
      num_pages,
      created_by,
      conversion_status
    )
    values (
      p_workspace_id,
      p_folder_id,
      p_data_room_id,
      v_title,
      v_file_type,
      p_storage_path,
      null,
      null,
      p_size_bytes,
      p_num_pages,
      p_user_id,
      p_conversion_status
    )
    returning * into v_document;

    perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);
  exception
    when unique_violation then
      return public.organize_refusal(
        'DOCUMENT_NAME_TAKEN',
        'A document with this name already exists in this location.'
      );
    when foreign_key_violation then
      return public.organize_refusal(
        'NOT_FOUND',
        'The destination folder no longer exists in this workspace'
      );
    when sqlstate 'P0006' then
      return public.organize_refusal(
        'DELETION_IN_PROGRESS',
        'The destination is being deleted. Try again later.'
      );
  end;

  return jsonb_build_object(
    'ok', true,
    'replayed', false,
    'document', public.organize_document_json(v_document)
  );
end;
$$;

comment on function public.insert_uploaded_document_for_caller(uuid, jsonb, uuid, uuid, uuid, text, text, text, bigint, integer, text) is
  'Records a verified upload as a document for an explicit caller, after checking that user''s edit right, the destination and the sibling titles; the same storage path returns the first document. Service role only.';

-- ------------------------------------------------------------
-- 5) Owner and grants: service role only
-- ------------------------------------------------------------

alter function public.organize_actor_is_valid(uuid, jsonb) owner to postgres;
alter function public.organize_user_can_edit_scope(uuid, uuid, uuid) owner to postgres;
alter function public.organize_refusal(text, text) owner to postgres;
alter function public.organize_folder_json(public.folders) owner to postgres;
alter function public.organize_document_json(public.documents) owner to postgres;
alter function public.organize_record_audit_event(jsonb, uuid, text, text, text, uuid, uuid, uuid, jsonb, jsonb) owner to postgres;
alter function public.organize_lock_document_titles(uuid, uuid, uuid) owner to postgres;
alter function public.organize_lock_folder_tree(uuid, uuid) owner to postgres;
alter function public.organize_folder_name(text) owner to postgres;
alter function public.create_folder_for_caller(uuid, jsonb, uuid, uuid, uuid, text) owner to postgres;
alter function public.rename_folder_for_caller(uuid, jsonb, uuid, uuid, text) owner to postgres;
alter function public.move_folder_for_caller(uuid, jsonb, uuid, uuid, uuid) owner to postgres;
alter function public.rename_document_for_caller(uuid, jsonb, uuid, uuid, text) owner to postgres;
alter function public.move_document_for_caller(uuid, jsonb, uuid, uuid, uuid) owner to postgres;
alter function public.insert_uploaded_document_for_caller(uuid, jsonb, uuid, uuid, uuid, text, text, text, bigint, integer, text) owner to postgres;

revoke all on function public.organize_actor_is_valid(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.organize_user_can_edit_scope(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.organize_refusal(text, text) from public, anon, authenticated;
revoke all on function public.organize_folder_json(public.folders) from public, anon, authenticated;
revoke all on function public.organize_document_json(public.documents) from public, anon, authenticated;
revoke all on function public.organize_record_audit_event(jsonb, uuid, text, text, text, uuid, uuid, uuid, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.organize_lock_document_titles(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.organize_lock_folder_tree(uuid, uuid) from public, anon, authenticated;
revoke all on function public.organize_folder_name(text) from public, anon, authenticated;
revoke all on function public.create_folder_for_caller(uuid, jsonb, uuid, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.rename_folder_for_caller(uuid, jsonb, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.move_folder_for_caller(uuid, jsonb, uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.rename_document_for_caller(uuid, jsonb, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.move_document_for_caller(uuid, jsonb, uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.insert_uploaded_document_for_caller(uuid, jsonb, uuid, uuid, uuid, text, text, text, bigint, integer, text) from public, anon, authenticated;

grant execute on function public.create_folder_for_caller(uuid, jsonb, uuid, uuid, uuid, text) to service_role;
grant execute on function public.rename_folder_for_caller(uuid, jsonb, uuid, uuid, text) to service_role;
grant execute on function public.move_folder_for_caller(uuid, jsonb, uuid, uuid, uuid) to service_role;
grant execute on function public.rename_document_for_caller(uuid, jsonb, uuid, uuid, text) to service_role;
grant execute on function public.move_document_for_caller(uuid, jsonb, uuid, uuid, uuid) to service_role;
grant execute on function public.insert_uploaded_document_for_caller(uuid, jsonb, uuid, uuid, uuid, text, text, text, bigint, integer, text) to service_role;
