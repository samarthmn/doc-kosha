-- A stored file belongs to the workspace of its row.
--
-- documents and document_versions name their files by storage path. For
-- everyone row-level security applies to (every signed-in user):
--   1) A new row, or a row moved to another workspace, may only name files
--      stored under its own workspace: workspaces/<workspace id>/... or the
--      older <workspace id>/...
--   2) The paths of an existing row cannot be changed. The app server does
--      that itself when a file is replaced, restored or converted.
--   3) A version belongs to a document of the same workspace.
--
-- Additive only: two trigger functions and their triggers. Existing rows are
-- neither read nor changed, and a row that does not follow the rules can
-- still be renamed, moved to another folder or deleted.
--
-- The service role and the database owner bypass row-level security and these
-- checks. The app server checks the paths it reads, restores and deletes.

create or replace function public.check_stored_file_paths()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_workspace_id text := new.workspace_id::text;
  v_path text;
begin
  if not row_security_active(tg_relid) then
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if new.storage_path is distinct from old.storage_path
      or new.converted_storage_path is distinct from old.converted_storage_path then
      raise exception 'Stored file paths cannot be changed directly'
        using errcode = '42501';
    end if;

    if new.workspace_id is not distinct from old.workspace_id then
      return new;
    end if;
  end if;

  foreach v_path in array array[new.storage_path, new.converted_storage_path]
  loop
    -- A missing path is left to the column's own not-null rule.
    if v_path is null then
      continue;
    end if;

    if v_workspace_id is null
      or not (
        starts_with(v_path, 'workspaces/' || v_workspace_id || '/')
        or starts_with(v_path, v_workspace_id || '/')
      )
      or strpos(v_path, '..') > 0
      or strpos(v_path, '//') > 0
      or strpos(v_path, chr(92)) > 0 then
      raise exception 'Stored file does not belong to this workspace'
        using errcode = '42501';
    end if;
  end loop;

  return new;
end;
$$;

create or replace function public.check_document_version_document()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if not row_security_active(tg_relid) then
    return new;
  end if;

  if not exists (
    select 1
    from public.documents document
    where document.id = new.document_id
      and document.workspace_id = new.workspace_id
  ) then
    raise exception 'Document does not belong to this workspace'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

revoke execute on function public.check_stored_file_paths()
  from public, anon, authenticated;
revoke execute on function public.check_document_version_document()
  from public, anon, authenticated;

drop trigger if exists check_documents_file_paths on public.documents;
create trigger check_documents_file_paths
before insert or update of workspace_id, storage_path, converted_storage_path
on public.documents
for each row execute function public.check_stored_file_paths();

drop trigger if exists check_document_versions_file_paths on public.document_versions;
create trigger check_document_versions_file_paths
before insert or update of workspace_id, storage_path, converted_storage_path
on public.document_versions
for each row execute function public.check_stored_file_paths();

drop trigger if exists check_document_versions_document on public.document_versions;
create trigger check_document_versions_document
before insert or update of workspace_id, document_id
on public.document_versions
for each row execute function public.check_document_version_document();
