-- Pre-AI, item 18: version and content lifecycles.
--
-- Additive only: one table, one trigger function with two triggers on
-- public.documents, and six functions. No existing table, column, policy or
-- function changes.
--
-- Derived content is anything computed from one version of a document: page
-- text, page image manifests, and later recognition or AI results. Each row
-- is bound to its workspace, its document, the version reference of the file
-- it came from and the rendition read (original PDF or converted PDF). A row
-- holds either a JSON payload or the path of one blob in storage.
--
-- Rules:
-- - A row is served only while it is active (invalidated_at is null), the
--   document exists in the same workspace and its current version reference
--   equals the row's. The service also checks the caller's rights at that
--   moment (src/modules/documents/server/derivedContent.ts). Old version
--   history never makes an obsolete row valid: the reference is computed
--   from the document's current storage_path only.
-- - A replacement, a redaction-replace, a restore or a reconversion
--   invalidates the document's rows of other versions in the same
--   transaction (trigger below); a deletion invalidates all of them. A
--   write for a version that is no longer current is refused, so a job that
--   finishes after a replacement cannot store stale content.
-- - Cleanup is per workspace: prune_document_derived_content marks stale
--   rows of one workspace, deletes those without a blob and lists those with
--   one; the app deletes the blobs, then delete_document_derived_content_rows
--   deletes their rows. Nothing outside the named workspace is read or
--   changed.
--
-- document_id has no foreign key on purpose: a deleted document's rows stay
-- (invalidated) until the cleanup job has removed their blobs. The workspace
-- key cascades: deleting a workspace removes its rows (its storage is
-- removed by the workspace deletion itself).
--
-- Row-level security is on with no policies: only the service role reads or
-- writes, through the functions below. Execute is granted to the service
-- role only.

-- ------------------------------------------------------------
-- 1) The version reference in SQL
-- ------------------------------------------------------------

-- Same rule as computeVersionRef (src/modules/documents/server/versionRef.ts):
-- "dv_" and the first 32 hex characters of
-- sha256("<workspace id>:<document id>:<storage_path>"). uuid::text is lower
-- case, as the TypeScript rule lower-cases the ids.
create or replace function public.document_version_ref(
  p_workspace_id uuid,
  p_document_id uuid,
  p_storage_path text
)
returns text
language sql
immutable
set search_path = ''
as $$
  select 'dv_' || left(
    encode(
      pg_catalog.sha256(
        convert_to(
          p_workspace_id::text || ':' || p_document_id::text || ':' || p_storage_path,
          'UTF8'
        )
      ),
      'hex'
    ),
    32
  );
$$;

-- ------------------------------------------------------------
-- 2) The table
-- ------------------------------------------------------------

create table public.document_derived_content (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  document_id uuid not null,
  version_ref text not null
    check (version_ref ~ '^dv_[0-9a-f]{32}$'),
  rendition text not null
    check (rendition in ('original', 'converted')),
  kind text not null
    check (kind ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  -- Distinguishes several items of one kind, for example a page range.
  item_key text not null default ''
    check (char_length(item_key) <= 200),
  payload jsonb
    check (payload is null or octet_length(payload::text) <= 8388608),
  blob_bucket text
    check (blob_bucket is null or blob_bucket in ('converted-documents', 'converted-data-room')),
  blob_path text,
  blob_content_type text
    check (blob_content_type is null or char_length(blob_content_type) <= 120),
  blob_bytes bigint
    check (blob_bytes is null or blob_bytes >= 0),
  created_at timestamptz not null default now(),
  invalidated_at timestamptz,
  invalidated_reason text
    check (
      invalidated_reason is null
      or invalidated_reason in ('replaced', 'deleted', 'superseded', 'stale', 'requested')
    ),
  -- Exactly one of a payload or a blob.
  constraint document_derived_content_one_body
    check ((payload is not null) <> (blob_path is not null)),
  constraint document_derived_content_blob_fields
    check (
      (blob_path is null and blob_bucket is null)
      or (blob_path is not null and blob_bucket is not null)
    ),
  -- Blobs live under the document's own prefix in its workspace.
  constraint document_derived_content_blob_path
    check (
      blob_path is null
      or (
        starts_with(
          blob_path,
          'workspaces/' || workspace_id::text || '/derived-content/' || document_id::text || '/'
        )
        and position('..' in blob_path) = 0
        and position('//' in blob_path) = 0
        and position(chr(92) in blob_path) = 0
        and char_length(blob_path) <= 1024
      )
    ),
  constraint document_derived_content_invalidation
    check ((invalidated_at is null) = (invalidated_reason is null))
);

comment on table public.document_derived_content is
  'Content derived from one version of a document (Pre-AI item 18). Served only while active, for the current version, to a caller with access.';

-- One active item per version, rendition, kind and key.
create unique index document_derived_content_active_key
  on public.document_derived_content (workspace_id, document_id, version_ref, rendition, kind, item_key)
  where invalidated_at is null;

create index document_derived_content_document_idx
  on public.document_derived_content (workspace_id, document_id);

create index document_derived_content_invalidated_idx
  on public.document_derived_content (workspace_id, invalidated_at)
  where invalidated_at is not null;

alter table public.document_derived_content enable row level security;

revoke all on table public.document_derived_content from public, anon, authenticated;
grant select, insert, update, delete on table public.document_derived_content to service_role;

-- ------------------------------------------------------------
-- 3) Invalidation in the same transaction as the change
-- ------------------------------------------------------------

create or replace function public.invalidate_document_derived_content_on_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    update public.document_derived_content content
    set invalidated_at = now(),
        invalidated_reason = 'deleted'
    where content.workspace_id = old.workspace_id
      and content.document_id = old.id
      and content.invalidated_at is null;
    return old;
  end if;

  -- A new current file (replace, redaction-replace, restore): rows of any
  -- other version go. A new converted PDF (reconversion): converted rows go.
  update public.document_derived_content content
  set invalidated_at = now(),
      invalidated_reason = 'replaced'
  where content.workspace_id = old.workspace_id
    and content.document_id = old.id
    and content.invalidated_at is null
    and (
      content.workspace_id <> new.workspace_id
      or content.version_ref <> public.document_version_ref(new.workspace_id, new.id, new.storage_path)
      or (
        content.rendition = 'converted'
        and new.converted_storage_path is distinct from old.converted_storage_path
      )
    );
  return new;
end;
$$;

revoke execute on function public.invalidate_document_derived_content_on_change()
  from public, anon, authenticated;

create trigger documents_invalidate_derived_content_on_update
after update of storage_path, converted_storage_path, workspace_id on public.documents
for each row
when (
  old.storage_path is distinct from new.storage_path
  or old.converted_storage_path is distinct from new.converted_storage_path
  or old.workspace_id is distinct from new.workspace_id
)
execute function public.invalidate_document_derived_content_on_change();

create trigger documents_invalidate_derived_content_on_delete
after delete on public.documents
for each row
execute function public.invalidate_document_derived_content_on_change();

-- ------------------------------------------------------------
-- 4) Writing one item
-- ------------------------------------------------------------

-- Stores one item for the document's current version. p_source_path is the
-- file the content was computed from: the document's storage_path for the
-- original rendition, its converted_storage_path for the converted one. The
-- document row is locked (share) so a replacement cannot commit in between;
-- a replacement after this commits invalidates the row through the trigger.
-- An active item under the same key is superseded (its blob is removed by
-- the cleanup).
--
-- Returns { ok: true, id } or { ok: false, code } with code NOT_FOUND (no
-- such document in the workspace), VERSION_CHANGED (the version or the
-- rendition's file is no longer current), CONFLICT (a concurrent write of
-- the same item won) or INVALID_INPUT.
create or replace function public.put_document_derived_content(
  p_workspace_id uuid,
  p_document_id uuid,
  p_version_ref text,
  p_rendition text,
  p_source_path text,
  p_kind text,
  p_item_key text,
  p_payload jsonb,
  p_blob_bucket text,
  p_blob_path text,
  p_blob_content_type text,
  p_blob_bytes bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_document record;
  v_current_path text;
  v_id uuid;
begin
  if p_workspace_id is null or p_document_id is null or p_version_ref is null
    or p_rendition is null or p_source_path is null or p_kind is null then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT');
  end if;

  select document.id, document.workspace_id, document.storage_path,
         document.converted_storage_path
  into v_document
  from public.documents document
  where document.id = p_document_id
    and document.workspace_id = p_workspace_id
  for share;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  end if;

  if public.document_version_ref(v_document.workspace_id, v_document.id, v_document.storage_path)
     <> p_version_ref then
    return jsonb_build_object('ok', false, 'code', 'VERSION_CHANGED');
  end if;

  v_current_path := case p_rendition
    when 'original' then v_document.storage_path
    when 'converted' then v_document.converted_storage_path
    else null
  end;
  if v_current_path is null or v_current_path <> p_source_path then
    return jsonb_build_object('ok', false, 'code', 'VERSION_CHANGED');
  end if;

  update public.document_derived_content content
  set invalidated_at = now(),
      invalidated_reason = 'superseded'
  where content.workspace_id = p_workspace_id
    and content.document_id = p_document_id
    and content.version_ref = p_version_ref
    and content.rendition = p_rendition
    and content.kind = p_kind
    and content.item_key = coalesce(p_item_key, '')
    and content.invalidated_at is null;

  insert into public.document_derived_content (
    workspace_id, document_id, version_ref, rendition, kind, item_key,
    payload, blob_bucket, blob_path, blob_content_type, blob_bytes
  )
  values (
    p_workspace_id, p_document_id, p_version_ref, p_rendition, p_kind,
    coalesce(p_item_key, ''), p_payload, p_blob_bucket, p_blob_path,
    p_blob_content_type, p_blob_bytes
  )
  returning id into v_id;

  return jsonb_build_object('ok', true, 'id', v_id);
exception
  when check_violation or not_null_violation then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT');
  when unique_violation then
    -- Another write for the same item committed first.
    return jsonb_build_object('ok', false, 'code', 'CONFLICT');
end;
$$;

-- ------------------------------------------------------------
-- 5) Reading one item
-- ------------------------------------------------------------

-- The active item for the document's current version, or null. The service
-- checks the caller's rights and the deletion state before it calls this;
-- this function checks again, in one statement, that the document exists in
-- the workspace and that p_version_ref is its current version.
create or replace function public.get_document_derived_content(
  p_workspace_id uuid,
  p_document_id uuid,
  p_version_ref text,
  p_rendition text,
  p_kind text,
  p_item_key text
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', content.id,
    'versionRef', content.version_ref,
    'rendition', content.rendition,
    'kind', content.kind,
    'itemKey', content.item_key,
    'payload', content.payload,
    'blobBucket', content.blob_bucket,
    'blobPath', content.blob_path,
    'blobContentType', content.blob_content_type,
    'blobBytes', content.blob_bytes,
    'createdAt', content.created_at
  )
  from public.document_derived_content content
  join public.documents document
    on document.id = content.document_id
   and document.workspace_id = content.workspace_id
  where content.workspace_id = p_workspace_id
    and content.document_id = p_document_id
    and content.version_ref = p_version_ref
    and content.rendition = p_rendition
    and content.kind = p_kind
    and content.item_key = coalesce(p_item_key, '')
    and content.invalidated_at is null
    and public.document_version_ref(document.workspace_id, document.id, document.storage_path)
        = content.version_ref
  limit 1;
$$;

-- ------------------------------------------------------------
-- 6) Invalidating a document's items
-- ------------------------------------------------------------

-- Marks every active item of the document (all versions) invalidated.
-- Returns how many rows it marked.
create or replace function public.invalidate_document_derived_content(
  p_workspace_id uuid,
  p_document_id uuid,
  p_reason text
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_reason is null
    or p_reason not in ('replaced', 'deleted', 'superseded', 'stale', 'requested') then
    raise exception 'invalid invalidation reason' using errcode = '22023';
  end if;

  update public.document_derived_content content
  set invalidated_at = now(),
      invalidated_reason = p_reason
  where content.workspace_id = p_workspace_id
    and content.document_id = p_document_id
    and content.invalidated_at is null;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- ------------------------------------------------------------
-- 7) Cleanup, one workspace at a time
-- ------------------------------------------------------------

-- 1. Marks the workspace's active rows that are no longer valid (document
--    gone, or not its current version) as stale.
-- 2. Deletes up to p_limit invalidated rows that have no blob.
-- 3. Lists up to p_limit invalidated rows that have a blob, oldest first.
--
-- Returns { deletedRows, blobs: [{ id, bucket, path }], more }. `more` is
-- true when invalidated rows remain after this call's work.
create or replace function public.prune_document_derived_content(
  p_workspace_id uuid,
  p_limit integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 1000);
  v_deleted integer;
  v_blobs jsonb;
  v_blob_count integer;
  v_more boolean;
begin
  if p_workspace_id is null then
    raise exception 'workspace is required' using errcode = '22023';
  end if;

  update public.document_derived_content content
  set invalidated_at = now(),
      invalidated_reason = 'stale'
  where content.workspace_id = p_workspace_id
    and content.invalidated_at is null
    and not exists (
      select 1
      from public.documents document
      where document.id = content.document_id
        and document.workspace_id = content.workspace_id
        and public.document_version_ref(document.workspace_id, document.id, document.storage_path)
            = content.version_ref
    );

  with doomed as (
    select content.id
    from public.document_derived_content content
    where content.workspace_id = p_workspace_id
      and content.invalidated_at is not null
      and content.blob_path is null
    order by content.invalidated_at, content.id
    limit v_limit
    for update skip locked
  )
  delete from public.document_derived_content content
  using doomed
  where content.id = doomed.id;
  get diagnostics v_deleted = row_count;

  select
    coalesce(
      jsonb_agg(
        jsonb_build_object('id', listed.id, 'bucket', listed.blob_bucket, 'path', listed.blob_path)
        order by listed.invalidated_at, listed.id
      ),
      '[]'::jsonb
    ),
    count(*)
  into v_blobs, v_blob_count
  from (
    select content.id, content.blob_bucket, content.blob_path, content.invalidated_at
    from public.document_derived_content content
    where content.workspace_id = p_workspace_id
      and content.invalidated_at is not null
      and content.blob_path is not null
    order by content.invalidated_at, content.id
    limit v_limit
  ) listed;

  select exists (
    select 1
    from public.document_derived_content content
    where content.workspace_id = p_workspace_id
      and content.invalidated_at is not null
      and (content.blob_path is null or v_blob_count >= v_limit)
  )
  into v_more;

  return jsonb_build_object(
    'deletedRows', v_deleted,
    'blobs', v_blobs,
    'more', v_more
  );
end;
$$;

-- Deletes invalidated rows of the workspace by id, after their blobs were
-- removed. Active rows and rows of other workspaces are never touched.
create or replace function public.delete_document_derived_content_rows(
  p_workspace_id uuid,
  p_ids uuid[]
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_workspace_id is null then
    raise exception 'workspace is required' using errcode = '22023';
  end if;
  if p_ids is null or cardinality(p_ids) = 0 then
    return 0;
  end if;
  if cardinality(p_ids) > 1000 then
    raise exception 'at most 1000 ids per call' using errcode = '22023';
  end if;

  delete from public.document_derived_content content
  where content.workspace_id = p_workspace_id
    and content.id = any (p_ids)
    and content.invalidated_at is not null;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- ------------------------------------------------------------
-- 8) Execute lockdown: service role only
-- ------------------------------------------------------------

revoke execute on function
  public.document_version_ref(uuid, uuid, text),
  public.put_document_derived_content(uuid, uuid, text, text, text, text, text, jsonb, text, text, text, bigint),
  public.get_document_derived_content(uuid, uuid, text, text, text, text),
  public.invalidate_document_derived_content(uuid, uuid, text),
  public.prune_document_derived_content(uuid, integer),
  public.delete_document_derived_content_rows(uuid, uuid[])
from public, anon, authenticated;

grant execute on function
  public.document_version_ref(uuid, uuid, text),
  public.put_document_derived_content(uuid, uuid, text, text, text, text, text, jsonb, text, text, text, bigint),
  public.get_document_derived_content(uuid, uuid, text, text, text, text),
  public.invalidate_document_derived_content(uuid, uuid, text),
  public.prune_document_derived_content(uuid, integer),
  public.delete_document_derived_content_rows(uuid, uuid[])
to service_role;
