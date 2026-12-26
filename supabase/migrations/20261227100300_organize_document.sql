-- One reviewed line of a document clean-up: a new name, a new folder, or both,
-- in one step for an explicit caller.
--
-- Additive only: one new function. The rename, move and folder functions of
-- 20261222100200_folder_document_services.sql keep working as they are, and
-- this one uses their helpers, so the rights and the name rules are the same.
--
--   organize_document_for_caller(p_user_id, p_actor, p_workspace_id,
--     p_document_id, p_version_ref, p_expected_title, p_expected_folder_id,
--     p_title, p_change_folder, p_folder_id, p_new_path)
--
-- - p_version_ref, p_expected_title and p_expected_folder_id are what the
--   person saw. If the file, its name or its folder is different now, the
--   line is refused.
-- - p_title: the new name, with or without the file type's ending. Null keeps
--   the name.
-- - p_change_folder false keeps the folder. True moves the document to
--   p_folder_id (null: the top level), or to the folder p_new_path names, from
--   the top level down. Folders of that path that exist are used; only the
--   missing ones are made.
--
-- Answers: { ok: true, changed, document, created_folders } or
-- { ok: false, code, message }. A refusal changes nothing and leaves no new
-- folder behind. A document that already has the new name and place answers
-- changed false, before the expected values are compared, so a request sent
-- twice changes the document once.
--
-- The document stays in its room, or among the workspace's own documents.
--
-- Folder limits are those of create_data_room_with_tree: 10 levels, 1,000
-- folders in one place, names of 1 to 120 characters without "/" or "\".
--
-- Locks, in this order: the document's row, the scope's folder tree (only for
-- a path), the destination's titles, then the deletion-claim locks of every
-- resource the write touches in one sorted call. The rename and move functions
-- take theirs in the same order, so lines sent at the same time wait for each
-- other and do not block each other for good. Only the titles of a folder made
-- here are locked last: nobody else knows that folder yet.
--
-- The right to edit is checked first, so that nothing is said to somebody
-- without it, and once more after the last lock: it can be lost while a line
-- waits for another one.
--
-- Audit: the actor is set for the transaction, and the triggers on documents
-- and folders write the entries. This function writes none itself.

create or replace function public.organize_document_for_caller(
  p_user_id uuid,
  p_actor jsonb,
  p_workspace_id uuid,
  p_document_id uuid,
  p_version_ref text,
  p_expected_title text,
  p_expected_folder_id uuid,
  p_title text,
  p_change_folder boolean,
  p_folder_id uuid,
  p_new_path text[]
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_max_folders constant integer := 1000;
  c_max_levels constant integer := 10;
  v_old public.documents%rowtype;
  v_new public.documents%rowtype;
  v_folder public.folders%rowtype;
  v_can_read boolean;
  v_extension text;
  v_base text;
  v_title text;
  v_names text[] := '{}'::text[];
  v_name text;
  v_levels integer := 0;
  v_known_levels integer := 0;
  v_found_id uuid;
  -- The destination, or while folders are missing the deepest one that exists.
  v_target uuid;
  v_created jsonb := '[]'::jsonb;
  v_previous_actor text;
begin
  if not public.organize_actor_is_valid(p_user_id, p_actor) or p_workspace_id is null then
    return public.organize_refusal('INVALID_CALLER', 'The caller is not valid.');
  end if;

  if p_document_id is null
    or p_version_ref is null
    or p_expected_title is null
    or p_change_folder is null
    or (p_title is null and not p_change_folder)
    or (not p_change_folder and (p_folder_id is not null or p_new_path is not null))
    or (p_folder_id is not null and p_new_path is not null) then
    return public.organize_refusal('INVALID_INPUT', 'Invalid input');
  end if;

  select * into v_old
  from public.documents d
  where d.id = p_document_id
    and d.workspace_id = p_workspace_id
  for update;
  if not found then
    return public.organize_refusal('NOT_FOUND', 'Document not found');
  end if;

  if v_old.data_room_id is null then
    v_can_read := public.user_can_access_workspace_documents(p_user_id, p_workspace_id);
  else
    v_can_read := public.user_can_access_data_room(p_user_id, v_old.data_room_id);
  end if;
  if not coalesce(v_can_read, false) then
    return public.organize_refusal('NOT_FOUND', 'Document not found');
  end if;

  if not public.organize_user_can_edit_scope(p_user_id, p_workspace_id, v_old.data_room_id) then
    return public.organize_refusal('FORBIDDEN', 'You cannot edit documents here.');
  end if;

  -- The new name, by the rules of rename_document_for_caller.
  v_title := v_old.title;
  if p_title is not null then
    v_extension := lower(btrim(coalesce(v_old.file_type, '')));
    if v_extension = '' then
      return public.organize_refusal(
        'INVALID_NAME',
        'This file has no file type, so it cannot be renamed.'
      );
    end if;
    v_base := btrim(p_title);
    if char_length(v_base) not between 1 and 200
      or strpos(v_base, '..') > 0
      or strpos(v_base, '/') > 0
      or strpos(v_base, E'\\') > 0 then
      return public.organize_refusal(
        'INVALID_NAME',
        'A name must be 1 to 200 characters, without "..", "/" or "\".'
      );
    end if;
    if right(lower(v_base), char_length(v_extension) + 1) = '.' || v_extension then
      v_base := btrim(left(v_base, char_length(v_base) - char_length(v_extension) - 1));
    end if;
    if v_base = '' then
      return public.organize_refusal(
        'INVALID_NAME',
        'A name needs more than the file type''s ending.'
      );
    end if;
    v_title := v_base || '.' || v_extension;
  end if;

  -- The destination. A path is followed as far as its folders exist.
  if not p_change_folder then
    v_target := v_old.folder_id;
  elsif p_new_path is null then
    v_target := p_folder_id;
  else
    v_levels := cardinality(p_new_path);
    if v_levels not between 1 and c_max_levels or array_ndims(p_new_path) <> 1 then
      return public.organize_refusal(
        'INVALID_INPUT',
        format('A folder path has 1 to %s levels.', c_max_levels)
      );
    end if;
    foreach v_name in array p_new_path loop
      v_name := public.organize_folder_name(v_name);
      if v_name is null then
        return public.organize_refusal(
          'INVALID_NAME',
          'A folder name must be 1 to 120 characters, without "/" or "\".'
        );
      end if;
      v_names := v_names || v_name;
    end loop;

    -- Two lines that name the same new folder take turns here: the second
    -- finds the folder the first one made.
    perform public.organize_lock_folder_tree(p_workspace_id, v_old.data_room_id);

    v_target := null;
    for v_level in 1..v_levels loop
      select f.id into v_found_id
      from public.folders f
      where f.workspace_id = p_workspace_id
        and f.data_room_id is not distinct from v_old.data_room_id
        and f.parent_folder_id is not distinct from v_target
        and lower(btrim(f.name)) = lower(v_names[v_level])
      order by (f.name = v_names[v_level]) desc, f.created_at, f.id
      limit 1;
      exit when not found;
      v_target := v_found_id;
      v_known_levels := v_level;
    end loop;
  end if;

  if v_old.title = v_title
    and v_known_levels = v_levels
    and v_old.folder_id is not distinct from v_target then
    return jsonb_build_object(
      'ok', true,
      'changed', false,
      'document', public.organize_document_json(v_old),
      'created_folders', '[]'::jsonb
    );
  end if;

  -- What the person saw must still be true. The row is locked, so it stays
  -- true until the change is saved.
  if public.document_version_ref(v_old.workspace_id, v_old.id, v_old.storage_path)
    is distinct from p_version_ref then
    return public.organize_refusal(
      'VERSION_CHANGED',
      'The file has changed since this was suggested.'
    );
  end if;
  if v_old.title is distinct from p_expected_title then
    return public.organize_refusal(
      'NAME_CHANGED',
      'The file was renamed since this was suggested.'
    );
  end if;
  if v_old.folder_id is distinct from p_expected_folder_id then
    return public.organize_refusal(
      'FOLDER_CHANGED',
      'The file was moved since this was suggested.'
    );
  end if;

  if v_old.conversion_status in ('pending', 'in_progress') then
    return public.organize_refusal(
      'DOCUMENT_PROCESSING',
      'This document is still processing. Please try again shortly.'
    );
  end if;

  if v_target is not null and v_target is distinct from v_old.folder_id then
    perform 1
    from public.folders f
    where f.id = v_target
      and f.workspace_id = p_workspace_id
      and f.data_room_id is not distinct from v_old.data_room_id
    for share;
    -- Another workspace, or another room of this one: not a destination.
    if not found then
      return public.organize_refusal('NOT_FOUND', 'Destination folder not found');
    end if;
  end if;

  if v_known_levels < v_levels and (
    select count(*)
    from public.folders f
    where f.workspace_id = p_workspace_id
      and f.data_room_id is not distinct from v_old.data_room_id
  ) + (v_levels - v_known_levels) > c_max_folders then
    return public.organize_refusal(
      'TOO_MANY_FOLDERS',
      format(
        'No new folder can be made, because this place would have more than %s folders. Choose an existing folder.',
        c_max_folders
      )
    );
  end if;

  v_previous_actor := current_setting('dockosha.audit_actor', true);
  begin
    if v_known_levels = v_levels then
      perform public.organize_lock_document_titles(
        v_old.workspace_id, v_old.data_room_id, v_target
      );
    end if;
    perform public.lock_document_deletion_resources(
      array[v_old.id],
      array_remove(array[v_old.folder_id, v_target], null)
    );

    perform public.set_audit_actor(p_actor);

    for v_level in v_known_levels + 1..v_levels loop
      insert into public.folders (
        workspace_id,
        data_room_id,
        parent_folder_id,
        name,
        created_by
      )
      values (
        p_workspace_id,
        v_old.data_room_id,
        v_target,
        v_names[v_level],
        p_user_id
      )
      on conflict do nothing
      returning * into v_folder;

      if found then
        v_created := v_created
          || jsonb_build_array(public.organize_folder_json(v_folder));
      else
        -- Made in the app at this moment, without the folder tree lock.
        select * into v_folder
        from public.folders f
        where f.workspace_id = p_workspace_id
          and f.data_room_id is not distinct from v_old.data_room_id
          and f.parent_folder_id is not distinct from v_target
          and lower(f.name) = lower(v_names[v_level]);
        if not found then
          raise exception 'the folder is gone' using errcode = 'DKO02';
        end if;
      end if;
      v_target := v_folder.id;
    end loop;

    if v_known_levels < v_levels then
      perform public.organize_lock_document_titles(
        v_old.workspace_id, v_old.data_room_id, v_target
      );
    end if;

    -- Every lock is held now. Raised, not returned, as below.
    if not public.organize_user_can_edit_scope(p_user_id, p_workspace_id, v_old.data_room_id) then
      raise exception 'the right to edit is gone' using errcode = 'DKO03';
    end if;

    -- Checked under the lock, so of two lines that want one name the second
    -- is refused. Raised, not returned: folders made above must go too.
    if exists (
      select 1
      from public.documents d
      where d.workspace_id = v_old.workspace_id
        and d.data_room_id is not distinct from v_old.data_room_id
        and d.folder_id is not distinct from v_target
        and d.id <> v_old.id
        and lower(btrim(d.title)) = lower(btrim(v_title))
    ) then
      raise exception 'the name is taken' using errcode = 'DKO01';
    end if;

    update public.documents d
    set title = v_title,
        folder_id = v_target
    where d.id = v_old.id
    returning * into v_new;

    perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);
  exception
    when sqlstate 'DKO01' or unique_violation then
      return public.organize_refusal(
        'DOCUMENT_NAME_TAKEN',
        'A file with this name already exists in the folder.'
      );
    when sqlstate 'DKO02' or foreign_key_violation then
      return public.organize_refusal('NOT_FOUND', 'Destination folder not found');
    when sqlstate 'DKO03' then
      return public.organize_refusal('FORBIDDEN', 'You cannot edit documents here.');
    when sqlstate 'P0006' then
      return public.organize_refusal(
        'DELETION_IN_PROGRESS',
        'This document or its destination is being deleted. Try again later.'
      );
  end;

  return jsonb_build_object(
    'ok', true,
    'changed', true,
    'document', public.organize_document_json(v_new),
    'created_folders', v_created
  );
end;
$$;

comment on function public.organize_document_for_caller(uuid, jsonb, uuid, uuid, text, text, uuid, text, boolean, uuid, text[]) is
  'Renames and moves one document in one step for an explicit caller: both changes or none, only while its version, name and folder are the expected ones, with missing folders of a path made in the same step. A repeated request answers changed false. Service role only.';

alter function public.organize_document_for_caller(uuid, jsonb, uuid, uuid, text, text, uuid, text, boolean, uuid, text[]) owner to postgres;
revoke all on function public.organize_document_for_caller(uuid, jsonb, uuid, uuid, text, text, uuid, text, boolean, uuid, text[]) from public, anon, authenticated;
grant execute on function public.organize_document_for_caller(uuid, jsonb, uuid, uuid, text, text, uuid, text, boolean, uuid, text[]) to service_role;
