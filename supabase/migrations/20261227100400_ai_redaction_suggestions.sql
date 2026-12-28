-- Redaction suggestions made by DocKosha AI, and the edit right in the step
-- that saves a redacted file.
--
-- Additive only: two columns, a wider check, two new functions and one more
-- pair of keys in the JSON of a set. Needs
-- 20261222100700_redaction_suggestions.sql and
-- 20261222100600_document_derived_content.sql. The app of the release before
-- keeps working on it: submit_redaction_suggestions stays as it is.
--
-- 1. A set has a source 'ai' and the pages nothing was looked for on, such as
--    scans. A set may have no suggestions when it names such pages, so that a
--    document nobody could check never looks like one without findings.
-- 2. store_redaction_suggestions takes the real page count of the version and
--    refuses a page past the end.
-- 3. replace_document_file_as_editor replaces a document's file only while
--    the named person may edit the document and the file they worked on is
--    still current, in one transaction.

-- ------------------------------------------------------------
-- 1) Tables
-- ------------------------------------------------------------

alter table public.redaction_suggestion_sets
  drop constraint redaction_suggestion_sets_source_check;

alter table public.redaction_suggestion_sets
  add constraint redaction_suggestion_sets_source_check
    check (source in ('synthetic', 'ai')),
  add column page_count integer
    constraint redaction_suggestion_sets_page_count_check
    check (page_count is null or page_count > 0),
  add column unchecked_pages integer[] not null default '{}'::integer[],
  add constraint redaction_suggestion_sets_unchecked_pages_check
    check (
      0 <= all (unchecked_pages)
      and (page_count is null or page_count > all (unchecked_pages))
    );

comment on column public.redaction_suggestion_sets.page_count is
  'Pages of the version the set was made for, counted by the document engine. Null for sets stored before it was kept.';
comment on column public.redaction_suggestion_sets.unchecked_pages is
  'Zero-based pages nothing was looked for on. The review shows them first.';

-- ------------------------------------------------------------
-- 2) One set as JSON, now with its page count and unchecked pages
-- ------------------------------------------------------------

create or replace function public.redaction_suggestion_set_json(p_set_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', suggestion_set.id,
    'documentId', suggestion_set.document_id,
    'versionRef', suggestion_set.version_ref,
    'source', suggestion_set.source,
    'pageCount', suggestion_set.page_count,
    'uncheckedPages', to_jsonb(suggestion_set.unchecked_pages),
    'createdAt', suggestion_set.created_at,
    'appliedAt', suggestion_set.applied_at,
    'appliedVersionRef', suggestion_set.applied_version_ref,
    'applying', suggestion_set.apply_token is not null
      and suggestion_set.apply_started_at > now() - interval '10 minutes',
    'suggestions', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', suggestion.id,
          'pageIndex', suggestion.page_index,
          'region', jsonb_build_object(
            'left', suggestion.region_left,
            'top', suggestion.region_top,
            'width', suggestion.region_width,
            'height', suggestion.region_height
          ),
          'label', suggestion.label,
          'state', suggestion.state,
          'reviewedBy', suggestion.reviewed_by,
          'reviewedAt', suggestion.reviewed_at
        )
        order by suggestion.ordinal
      )
      from public.redaction_suggestions suggestion
      where suggestion.set_id = suggestion_set.id
    ), '[]'::jsonb)
  )
  from public.redaction_suggestion_sets suggestion_set
  where suggestion_set.id = p_set_id;
$$;

-- ------------------------------------------------------------
-- 3) Storing a set
-- ------------------------------------------------------------

-- p_suggestions: [{ pageIndex, region: { left, top, width, height }, label }],
-- up to 800 entries. It may be empty only when p_unchecked_pages is not.
-- p_page_count: the page count of the version p_version_ref, or null when it
-- could not be read. It is asked for last, so every other refusal, and the
-- answer to a repeated request key, comes first.
--
-- Returns { ok: true, replayed, set } or { ok: false, code } with code
-- NOT_FOUND, FORBIDDEN, VERSION_CHANGED, DOCUMENT_DELETING,
-- REQUEST_KEY_REUSED, PAGE_COUNT_UNKNOWN, PAGE_OUT_OF_RANGE or INVALID_INPUT.
create or replace function public.store_redaction_suggestions(
  p_user_id uuid,
  p_actor jsonb,
  p_actor_key text,
  p_workspace_id uuid,
  p_document_id uuid,
  p_version_ref text,
  p_source text,
  p_request_key text,
  p_suggestions jsonb,
  p_unchecked_pages integer[],
  p_page_count integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_document record;
  v_right text;
  v_unchecked integer[];
  v_hash text;
  v_existing record;
  v_set_id uuid;
begin
  if p_user_id is null or p_workspace_id is null or p_document_id is null
    or p_version_ref is null or p_actor_key is null or p_source is null
    or p_suggestions is null or jsonb_typeof(p_suggestions) <> 'array'
    or jsonb_array_length(p_suggestions) > 800 then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT');
  end if;

  select coalesce(array_agg(distinct listed.page order by listed.page), '{}'::integer[])
  into v_unchecked
  from unnest(p_unchecked_pages) as listed (page)
  where listed.page is not null;

  if jsonb_array_length(p_suggestions) = 0 and cardinality(v_unchecked) = 0 then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT');
  end if;

  -- Two requests with the same key wait for each other here, so the second
  -- finds the first one's set.
  select document.id, document.workspace_id, document.data_room_id,
         document.storage_path
  into v_document
  from public.documents document
  where document.id = p_document_id
    and document.workspace_id = p_workspace_id
  for no key update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  end if;

  v_right := public.redaction_suggestion_document_right(
    p_user_id, p_workspace_id, v_document.data_room_id
  );
  if v_right = 'none' then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  elsif v_right <> 'edit' then
    return jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  end if;

  if exists (
    select 1
    from public.document_deletion_claims claim
    where claim.workspace_id = p_workspace_id
      and claim.status = 'active'
      and claim.document_ids @> array[p_document_id]
  ) then
    return jsonb_build_object('ok', false, 'code', 'DOCUMENT_DELETING');
  end if;

  v_hash := encode(
    pg_catalog.sha256(convert_to(
      p_version_ref || chr(10) || p_source || chr(10)
        || array_to_string(v_unchecked, ',') || chr(10) || p_suggestions::text,
      'UTF8'
    )),
    'hex'
  );

  if p_request_key is not null then
    select suggestion_set.id, suggestion_set.request_hash
    into v_existing
    from public.redaction_suggestion_sets suggestion_set
    where suggestion_set.workspace_id = p_workspace_id
      and suggestion_set.document_id = p_document_id
      and suggestion_set.actor_key = p_actor_key
      and suggestion_set.request_key = p_request_key;
    if found then
      if v_existing.request_hash is distinct from v_hash then
        return jsonb_build_object('ok', false, 'code', 'REQUEST_KEY_REUSED');
      end if;
      return jsonb_build_object(
        'ok', true,
        'replayed', true,
        'set', public.redaction_suggestion_set_json(v_existing.id)
      );
    end if;
  end if;

  if public.document_version_ref(v_document.workspace_id, v_document.id, v_document.storage_path)
     <> p_version_ref then
    return jsonb_build_object('ok', false, 'code', 'VERSION_CHANGED');
  end if;

  if p_page_count is null or p_page_count < 1 then
    return jsonb_build_object('ok', false, 'code', 'PAGE_COUNT_UNKNOWN');
  end if;
  if p_page_count <= any (v_unchecked) or exists (
    select 1
    from jsonb_array_elements(p_suggestions) as entry (value)
    where (entry.value ->> 'pageIndex')::integer >= p_page_count
  ) then
    return jsonb_build_object('ok', false, 'code', 'PAGE_OUT_OF_RANGE');
  end if;

  insert into public.redaction_suggestion_sets (
    workspace_id, document_id, version_ref, source, submitted_by, actor,
    actor_key, request_key, request_hash, page_count, unchecked_pages
  )
  values (
    p_workspace_id, p_document_id, p_version_ref, p_source,
    p_user_id, p_actor, p_actor_key, p_request_key, v_hash,
    p_page_count, v_unchecked
  )
  returning id into v_set_id;

  insert into public.redaction_suggestions (
    set_id, workspace_id, document_id, ordinal, page_index,
    region_left, region_top, region_width, region_height, label
  )
  select
    v_set_id,
    p_workspace_id,
    p_document_id,
    (entry.ordinality - 1)::integer,
    (entry.value ->> 'pageIndex')::integer,
    (entry.value -> 'region' ->> 'left')::double precision,
    (entry.value -> 'region' ->> 'top')::double precision,
    (entry.value -> 'region' ->> 'width')::double precision,
    (entry.value -> 'region' ->> 'height')::double precision,
    btrim(entry.value ->> 'label')
  from jsonb_array_elements(p_suggestions) with ordinality as entry (value, ordinality);

  return jsonb_build_object(
    'ok', true,
    'replayed', false,
    'set', public.redaction_suggestion_set_json(v_set_id)
  );
exception
  when check_violation or not_null_violation or invalid_text_representation
    or numeric_value_out_of_range then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT');
  when unique_violation then
    -- The same request key, committed by the release before.
    return jsonb_build_object('ok', false, 'code', 'REQUEST_KEY_REUSED');
end;
$$;

comment on function public.store_redaction_suggestions(uuid, jsonb, text, uuid, uuid, text, text, text, jsonb, integer[], integer) is
  'Stores redaction suggestions and the pages that were not checked for the current version of a document, after checking the named person''s edit right and every page number. Service role only.';

-- ------------------------------------------------------------
-- 4) Saving a redacted file
-- ------------------------------------------------------------

-- Making the redacted file takes a while. The person may lose the edit right,
-- or somebody may replace the file, in that time. Both are checked here, with
-- the document row locked, in the transaction that saves.
--
-- p_expected_title is the name the new name was made from; null checks no
-- name. p_title null keeps the name. Folder and room never change.
--
-- Returns { ok: true, document } or { ok: false, code } with code NOT_FOUND,
-- FORBIDDEN or VERSION_CHANGED. A document that is being deleted raises P0006,
-- as every other write to it does.
create or replace function public.replace_document_file_as_editor(
  p_user_id uuid,
  p_workspace_id uuid,
  p_document_id uuid,
  p_expected_storage_path text,
  p_expected_title text,
  p_title text,
  p_file_type text,
  p_storage_path text,
  p_converted_storage_path text,
  p_conversion_status text,
  p_size_bytes bigint,
  p_num_pages integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_document public.documents%rowtype;
begin
  select document.*
  into v_document
  from public.documents document
  where document.id = p_document_id
    and document.workspace_id = p_workspace_id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  end if;

  if public.redaction_suggestion_document_right(
    p_user_id, p_workspace_id, v_document.data_room_id
  ) is distinct from 'edit' then
    return jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  end if;

  if v_document.storage_path is distinct from p_expected_storage_path
    or (p_expected_title is not null and v_document.title is distinct from p_expected_title) then
    return jsonb_build_object('ok', false, 'code', 'VERSION_CHANGED');
  end if;

  update public.documents document
  set title = coalesce(p_title, document.title),
      file_type = p_file_type,
      storage_path = p_storage_path,
      converted_storage_path = p_converted_storage_path,
      conversion_status = p_conversion_status,
      conversion_claim_id = null,
      size_bytes = p_size_bytes,
      num_pages = p_num_pages
  where document.id = v_document.id
  returning document.* into v_document;

  return jsonb_build_object(
    'ok', true,
    'document', jsonb_build_object(
      'id', v_document.id,
      'workspace_id', v_document.workspace_id,
      'data_room_id', v_document.data_room_id,
      'folder_id', v_document.folder_id,
      'title', v_document.title,
      'file_type', v_document.file_type,
      'storage_path', v_document.storage_path,
      'converted_storage_path', v_document.converted_storage_path,
      'conversion_status', v_document.conversion_status,
      'size_bytes', v_document.size_bytes,
      'created_at', v_document.created_at,
      'created_by', v_document.created_by
    )
  );
end;
$$;

comment on function public.replace_document_file_as_editor(uuid, uuid, uuid, text, text, text, text, text, text, text, bigint, integer) is
  'Replaces a document''s current file while the named person may edit the document and the expected file is still current, in one transaction. Service role only.';

-- ------------------------------------------------------------
-- 5) Execute lockdown: service role only
-- ------------------------------------------------------------

revoke execute on function
  public.redaction_suggestion_set_json(uuid),
  public.store_redaction_suggestions(uuid, jsonb, text, uuid, uuid, text, text, text, jsonb, integer[], integer),
  public.replace_document_file_as_editor(uuid, uuid, uuid, text, text, text, text, text, text, text, bigint, integer)
from public, anon, authenticated;

grant execute on function
  public.redaction_suggestion_set_json(uuid),
  public.store_redaction_suggestions(uuid, jsonb, text, uuid, uuid, text, text, text, jsonb, integer[], integer),
  public.replace_document_file_as_editor(uuid, uuid, uuid, text, text, text, text, text, text, text, bigint, integer)
to service_role;
