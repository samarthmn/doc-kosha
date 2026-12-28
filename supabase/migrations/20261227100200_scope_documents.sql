-- The files of a scope for a service caller, one page at a time
-- (src/modules/documents/server/scopeList.ts).
--
-- Additive only: one function and one index. No table, column, policy, trigger
-- or existing function changes.
--
-- A scope is one document, up to 200 chosen documents, a folder with every
-- folder below it, a data room, or the workspace's own documents (the
-- library). The function answers one page of its files, ordered by document
-- id, from one snapshot of the database: rights, folders, files and running
-- deletions are read together. It opens no file and has no limit on the number
-- of files. The id of the last row looked at is the cursor, so a file that is
-- moved or renamed between two pages is neither listed twice nor skipped.
--
-- What is never listed:
-- - a file the user may not read now, or of another workspace;
-- - a file that an active deletion covers;
-- - a file in a folder that does not reach the top level of its own room or of
--   the library. No screen shows such a file either.
--
-- Rights are those of the named user (20261222100000_service_callers.sql).

-- ------------------------------------------------------------
-- 1) An index in the order of the pages
-- ------------------------------------------------------------

create index if not exists documents_place_id_idx
  on public.documents (workspace_id, data_room_id, id);

-- ------------------------------------------------------------
-- 2) One page of a scope
-- ------------------------------------------------------------

-- p_scope_kind: document, documents, folder, data_room or library.
-- p_scope_id: the document, folder or room; null for the other two.
-- p_document_ids: the chosen documents; null for the other kinds.
-- p_after_id: the cursor; null for the first page.
--
-- Returns { ok: false, code } with code INVALID_INPUT, NOT_FOUND (a document,
-- folder or room that is missing, elsewhere, being deleted or not the user's
-- to read) or FORBIDDEN (no read right for the library), or
-- { ok: true, dataRoomId, name, items, lastId, more }. lastId and more describe
-- the rows looked at, so a page with fewer items than the limit, or none, can
-- still have a next one.
create or replace function public.service_list_scope_documents(
  p_user_id uuid,
  p_workspace_id uuid,
  p_scope_kind text,
  p_scope_id uuid,
  p_document_ids uuid[],
  p_after_id uuid,
  p_limit integer
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 100), 1), 500);
  v_found boolean := false;
  v_room uuid;
  v_name text;
  v_allowed boolean;
  v_library boolean := false;
  v_rooms uuid[] := '{}'::uuid[];
  v_folders uuid[] := '{}'::uuid[];
  v_ids uuid[];
  v_more boolean := false;
  v_items jsonb;
begin
  if p_user_id is null or p_workspace_id is null or p_scope_kind is null
    or p_scope_kind not in ('document', 'documents', 'folder', 'data_room', 'library')
    or (p_scope_kind in ('document', 'folder', 'data_room')) <> (p_scope_id is not null)
    or (p_scope_kind = 'documents') <> (p_document_ids is not null)
    or coalesce(cardinality(p_document_ids), 0) > 200 then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT');
  end if;

  -- Where the scope is, and whether the user may read there now.
  if p_scope_kind = 'documents' then
    v_library := public.user_can_access_workspace_documents(p_user_id, p_workspace_id);
    select coalesce(array_agg(place.room_id), '{}'::uuid[])
    into v_rooms
    from (
      select distinct document.data_room_id as room_id
      from public.documents document
      where document.id = any (p_document_ids)
        and document.workspace_id = p_workspace_id
        and document.data_room_id is not null
    ) place
    join public.data_rooms room
      on room.id = place.room_id
     and room.workspace_id = p_workspace_id
    where public.user_can_access_data_room(p_user_id, room.id);
  else
    if p_scope_kind = 'document' then
      select true, document.data_room_id, document.title
      into v_found, v_room, v_name
      from public.documents document
      where document.id = p_scope_id
        and document.workspace_id = p_workspace_id
        and not exists (
          select 1
          from public.document_deletion_claims claim
          where claim.workspace_id = p_workspace_id
            and claim.status = 'active'
            and claim.document_ids @> array[document.id]
        );
    elsif p_scope_kind = 'folder' then
      select true, folder.data_room_id, folder.name
      into v_found, v_room, v_name
      from public.folders folder
      where folder.id = p_scope_id
        and folder.workspace_id = p_workspace_id;
    elsif p_scope_kind = 'data_room' then
      select true, room.id, room.name
      into v_found, v_room, v_name
      from public.data_rooms room
      where room.id = p_scope_id
        and room.workspace_id = p_workspace_id;
    else
      v_found := true;
    end if;

    if v_found is not true then
      return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
    end if;

    if v_room is null then
      v_allowed := public.user_can_access_workspace_documents(p_user_id, p_workspace_id);
    else
      v_allowed := public.user_can_access_data_room(p_user_id, v_room)
        and exists (
          select 1
          from public.data_rooms room
          where room.id = v_room
            and room.workspace_id = p_workspace_id
        );
    end if;
    if v_allowed is not true then
      return jsonb_build_object(
        'ok', false,
        'code', case when p_scope_kind = 'library' then 'FORBIDDEN' else 'NOT_FOUND' end
      );
    end if;
  end if;

  -- The ids of the page and one more, to tell whether others follow.
  if p_scope_kind in ('document', 'documents') then
    select array_agg(listed.id order by listed.id)
    into v_ids
    from (
      select document.id
      from public.documents document
      where document.id = any (
          case when p_scope_kind = 'document' then array[p_scope_id] else p_document_ids end
        )
        and document.workspace_id = p_workspace_id
        and (p_after_id is null or document.id > p_after_id)
        and (
          p_scope_kind = 'document'
          or (document.data_room_id is null and v_library)
          or document.data_room_id = any (v_rooms)
        )
        and not exists (
          select 1
          from public.document_deletion_claims claim
          where claim.workspace_id = p_workspace_id
            and claim.status = 'active'
            and claim.document_ids @> array[document.id]
        )
      order by document.id
      limit v_limit + 1
    ) listed;
  elsif p_scope_kind = 'folder' then
    -- union, not union all: a folder is visited once even in a loop.
    with recursive below as (
      select p_scope_id as id
      union
      select child.id
      from public.folders child
      join below parent on child.parent_folder_id = parent.id
      where child.workspace_id = p_workspace_id
        and child.data_room_id is not distinct from v_room
    )
    select array_agg(below.id)
    into v_folders
    from below;

    select array_agg(listed.id order by listed.id)
    into v_ids
    from (
      select document.id
      from public.documents document
      where document.workspace_id = p_workspace_id
        and document.data_room_id is not distinct from v_room
        and document.folder_id = any (v_folders)
        and (p_after_id is null or document.id > p_after_id)
        and not exists (
          select 1
          from public.document_deletion_claims claim
          where claim.workspace_id = p_workspace_id
            and claim.status = 'active'
            and claim.document_ids @> array[document.id]
        )
      order by document.id
      limit v_limit + 1
    ) listed;
  elsif v_room is not null then
    select array_agg(listed.id order by listed.id)
    into v_ids
    from (
      select document.id
      from public.documents document
      where document.workspace_id = p_workspace_id
        and document.data_room_id = v_room
        and (p_after_id is null or document.id > p_after_id)
        and not exists (
          select 1
          from public.document_deletion_claims claim
          where claim.workspace_id = p_workspace_id
            and claim.status = 'active'
            and claim.document_ids @> array[document.id]
        )
      order by document.id
      limit v_limit + 1
    ) listed;
  else
    select array_agg(listed.id order by listed.id)
    into v_ids
    from (
      select document.id
      from public.documents document
      where document.workspace_id = p_workspace_id
        and document.data_room_id is null
        and (p_after_id is null or document.id > p_after_id)
        and not exists (
          select 1
          from public.document_deletion_claims claim
          where claim.workspace_id = p_workspace_id
            and claim.status = 'active'
            and claim.document_ids @> array[document.id]
        )
      order by document.id
      limit v_limit + 1
    ) listed;
  end if;

  v_ids := coalesce(v_ids, '{}'::uuid[]);
  if cardinality(v_ids) > v_limit then
    v_more := true;
    v_ids := v_ids[1:v_limit];
  end if;

  -- The files with their folder names, from each file's folder up to the top.
  with recursive page as (
    select
      document.id,
      document.data_room_id,
      document.folder_id,
      document.title,
      document.file_type,
      document.size_bytes,
      document.num_pages,
      document.conversion_status,
      document.storage_path,
      document.converted_storage_path
    from public.documents document
    where document.id = any (v_ids)
      and document.workspace_id = p_workspace_id
  ),
  place as (
    select distinct page.data_room_id, page.folder_id
    from page
    where page.folder_id is not null
  ),
  upward as (
    select
      place.data_room_id,
      place.folder_id,
      folder.parent_folder_id,
      folder.name,
      1 as steps
    from place
    join public.folders folder
      on folder.id = place.folder_id
     and folder.workspace_id = p_workspace_id
     and folder.data_room_id is not distinct from place.data_room_id
    union all
    select
      upward.data_room_id,
      upward.folder_id,
      folder.parent_folder_id,
      folder.name,
      upward.steps + 1
    from upward
    join public.folders folder
      on folder.id = upward.parent_folder_id
     and folder.workspace_id = p_workspace_id
     and folder.data_room_id is not distinct from upward.data_room_id
    -- Ends a loop; no real tree is this deep.
    where upward.steps < 100
  ),
  path as (
    select
      upward.data_room_id,
      upward.folder_id,
      jsonb_agg(upward.name order by upward.steps desc) as names
    from upward
    group by upward.data_room_id, upward.folder_id
    having bool_or(upward.parent_folder_id is null)
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'documentId', page.id,
        'versionRef', public.document_version_ref(p_workspace_id, page.id, page.storage_path),
        'title', page.title,
        'fileType', page.file_type,
        'sizeBytes', page.size_bytes,
        'dataRoomId', page.data_room_id,
        'folderId', page.folder_id,
        'folderPath', coalesce(path.names, '[]'::jsonb),
        'numPages', page.num_pages,
        'hasFile', btrim(page.storage_path) <> '',
        'hasConvertedFile',
          page.conversion_status = 'completed'
          and btrim(coalesce(page.converted_storage_path, '')) <> ''
      )
      order by page.id
    ),
    '[]'::jsonb
  )
  into v_items
  from page
  left join path
    on path.folder_id = page.folder_id
   and path.data_room_id is not distinct from page.data_room_id
  where page.folder_id is null
     or path.folder_id is not null;

  return jsonb_build_object(
    'ok', true,
    'dataRoomId', v_room,
    'name', v_name,
    'items', v_items,
    'lastId', v_ids[cardinality(v_ids)],
    'more', v_more
  );
end;
$$;

comment on function public.service_list_scope_documents(uuid, uuid, text, uuid, uuid[], uuid, integer) is
  'One page, by document id, of the files of a document, chosen documents, a folder, a data room or the library that the named user may read now. Service role only.';

-- ------------------------------------------------------------
-- 3) Owner and grants: service role only
-- ------------------------------------------------------------

alter function public.service_list_scope_documents(uuid, uuid, text, uuid, uuid[], uuid, integer) owner to postgres;

revoke all on function public.service_list_scope_documents(uuid, uuid, text, uuid, uuid[], uuid, integer) from public, anon, authenticated;

grant execute on function public.service_list_scope_documents(uuid, uuid, text, uuid, uuid[], uuid, integer) to service_role;
