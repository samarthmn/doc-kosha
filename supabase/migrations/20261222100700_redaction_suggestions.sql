-- Pre-AI, item 21: redaction suggestions, reviewed by a person and applied
-- through the existing redaction engine.
--
-- Additive only: two tables, their read policies and five functions. Needs
-- public.document_version_ref from 20261222100600_document_derived_content.sql
-- and the user_* rights helpers from 20261222100000_service_callers.sql.
--
-- A suggestion set is bound to one document and to the version reference of
-- the file it was made for. Each suggestion is one region on one page:
-- page_index is zero-based, the region is { left, top, width, height } in
-- percent of the page as displayed (after rotation), the same contract as
-- /api/documents/redaction. A person approves or rejects each suggestion;
-- only approved regions are ever sent to the engine.
--
-- A set whose version reference is no longer the document's current one is
-- out of date: it can be read but not reviewed or applied. Applying claims
-- the set (one apply at a time), and the app marks it applied only after the
-- engine's output passed the text check and replaced the document. An
-- applied set is final.
--
-- source is 'synthetic' for now (suggestions made for testing, or by the
-- add-on's test path); later sources are added by a later migration.
--
-- Row-level security: members read sets and suggestions of documents they
-- may read (the policy asks public.documents, whose own policy applies).
-- Nobody writes through PostgREST: every write is one of the functions
-- below, service role only, which check the named user's rights themselves.

-- ------------------------------------------------------------
-- 1) Tables
-- ------------------------------------------------------------

create table public.redaction_suggestion_sets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  document_id uuid not null references public.documents (id) on delete cascade,
  version_ref text not null
    check (version_ref ~ '^dv_[0-9a-f]{32}$'),
  source text not null default 'synthetic'
    check (source in ('synthetic')),
  -- The member whose rights applied, and the audit actor (member, key or
  -- grant) of the submission.
  submitted_by uuid not null,
  actor jsonb not null
    check (jsonb_typeof(actor) = 'object' and actor ->> 'type' in ('member', 'key', 'agent')),
  -- Idempotency: the same actor and request key return the first set.
  actor_key text not null
    check (char_length(actor_key) between 1 and 240),
  request_key text
    check (request_key is null or char_length(request_key) between 1 and 200),
  request_hash text,
  apply_token uuid,
  apply_started_at timestamptz,
  applied_at timestamptz,
  applied_by uuid,
  applied_version_ref text
    check (applied_version_ref is null or applied_version_ref ~ '^dv_[0-9a-f]{32}$'),
  created_at timestamptz not null default now(),
  constraint redaction_suggestion_sets_request_key
    unique (workspace_id, document_id, actor_key, request_key)
);

create index redaction_suggestion_sets_document_idx
  on public.redaction_suggestion_sets (workspace_id, document_id, created_at desc);

create table public.redaction_suggestions (
  id uuid primary key default gen_random_uuid(),
  set_id uuid not null references public.redaction_suggestion_sets (id) on delete cascade,
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  document_id uuid not null references public.documents (id) on delete cascade,
  ordinal integer not null check (ordinal >= 0),
  page_index integer not null check (page_index between 0 and 99999),
  region_left double precision not null
    check (region_left >= 0 and region_left <= 100),
  region_top double precision not null
    check (region_top >= 0 and region_top <= 100),
  region_width double precision not null
    check (region_width > 0 and region_width <= 100),
  region_height double precision not null
    check (region_height > 0 and region_height <= 100),
  label text not null
    check (char_length(btrim(label)) between 1 and 120),
  state text not null default 'pending'
    check (state in ('pending', 'approved', 'rejected')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint redaction_suggestions_inside_page
    check (region_left + region_width <= 100.000001 and region_top + region_height <= 100.000001),
  constraint redaction_suggestions_review
    check ((state = 'pending') = (reviewed_at is null)),
  constraint redaction_suggestions_ordinal unique (set_id, ordinal)
);

create index redaction_suggestions_document_idx
  on public.redaction_suggestions (workspace_id, document_id);

alter table public.redaction_suggestion_sets enable row level security;
alter table public.redaction_suggestions enable row level security;

revoke all on table public.redaction_suggestion_sets from public, anon, authenticated;
revoke all on table public.redaction_suggestions from public, anon, authenticated;
grant select on table public.redaction_suggestion_sets to authenticated;
grant select on table public.redaction_suggestions to authenticated;
grant select, insert, update, delete on table public.redaction_suggestion_sets to service_role;
grant select, insert, update, delete on table public.redaction_suggestions to service_role;

-- Like documents: visible when the member may read the document. The
-- subquery runs under the member's own documents_select policy.
create policy redaction_suggestion_sets_select
on public.redaction_suggestion_sets
for select
to authenticated
using (
  exists (
    select 1
    from public.documents document
    where document.id = redaction_suggestion_sets.document_id
      and document.workspace_id = redaction_suggestion_sets.workspace_id
  )
);

create policy redaction_suggestions_select
on public.redaction_suggestions
for select
to authenticated
using (
  exists (
    select 1
    from public.documents document
    where document.id = redaction_suggestions.document_id
      and document.workspace_id = redaction_suggestions.workspace_id
  )
);

-- ------------------------------------------------------------
-- 2) Shared checks
-- ------------------------------------------------------------

-- 'edit', 'read' or 'none' for the named user on the document's scope.
create or replace function public.redaction_suggestion_document_right(
  p_user_id uuid,
  p_workspace_id uuid,
  p_data_room_id uuid
)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_data_room_id is not null then
    if public.user_can_edit_data_room(p_user_id, p_data_room_id) then
      return 'edit';
    elsif public.user_can_access_data_room(p_user_id, p_data_room_id) then
      return 'read';
    end if;
    return 'none';
  end if;
  if public.user_can_edit_workspace_documents(p_user_id, p_workspace_id) then
    return 'edit';
  elsif public.user_can_access_workspace_documents(p_user_id, p_workspace_id) then
    return 'read';
  end if;
  return 'none';
end;
$$;

-- One set as JSON, with its suggestions in order.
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
-- 3) Submitting a set
-- ------------------------------------------------------------

-- p_suggestions: [{ pageIndex, region: { left, top, width, height }, label }],
-- 1 to 800 entries, already validated by the service (the table checks
-- again). The named user must be able to edit the document's scope; the
-- version must be current; the document must not be being deleted.
--
-- Returns { ok: true, replayed, set } or { ok: false, code } with code
-- NOT_FOUND, FORBIDDEN, VERSION_CHANGED, DOCUMENT_DELETING,
-- REQUEST_KEY_REUSED or INVALID_INPUT.
create or replace function public.submit_redaction_suggestions(
  p_user_id uuid,
  p_actor jsonb,
  p_actor_key text,
  p_workspace_id uuid,
  p_document_id uuid,
  p_version_ref text,
  p_source text,
  p_request_key text,
  p_suggestions jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_document record;
  v_right text;
  v_hash text;
  v_existing record;
  v_set_id uuid;
begin
  if p_user_id is null or p_workspace_id is null or p_document_id is null
    or p_version_ref is null or p_actor_key is null
    or p_suggestions is null or jsonb_typeof(p_suggestions) <> 'array'
    or jsonb_array_length(p_suggestions) not between 1 and 800 then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT');
  end if;

  select document.id, document.workspace_id, document.data_room_id,
         document.storage_path
  into v_document
  from public.documents document
  where document.id = p_document_id
    and document.workspace_id = p_workspace_id
  for share;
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
    pg_catalog.sha256(convert_to(p_version_ref || chr(10) || p_suggestions::text, 'UTF8')),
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

  insert into public.redaction_suggestion_sets (
    workspace_id, document_id, version_ref, source, submitted_by, actor,
    actor_key, request_key, request_hash
  )
  values (
    p_workspace_id, p_document_id, p_version_ref, coalesce(p_source, 'synthetic'),
    p_user_id, p_actor, p_actor_key, p_request_key, v_hash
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
    -- The same request key committed concurrently.
    return jsonb_build_object('ok', false, 'code', 'REQUEST_KEY_REUSED');
end;
$$;

-- ------------------------------------------------------------
-- 4) Listing a document's sets
-- ------------------------------------------------------------

-- The newest sets of a document (at most p_limit, 1 to 20) and the
-- document's current version reference. The service checks the caller's
-- read right first. Returns null when the document is not in the workspace.
create or replace function public.list_redaction_suggestion_sets(
  p_workspace_id uuid,
  p_document_id uuid,
  p_limit integer
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'currentVersionRef',
    public.document_version_ref(document.workspace_id, document.id, document.storage_path),
    'sets', coalesce((
      select jsonb_agg(public.redaction_suggestion_set_json(recent.id) order by recent.created_at desc, recent.id)
      from (
        select suggestion_set.id, suggestion_set.created_at
        from public.redaction_suggestion_sets suggestion_set
        where suggestion_set.workspace_id = document.workspace_id
          and suggestion_set.document_id = document.id
        order by suggestion_set.created_at desc, suggestion_set.id
        limit least(greatest(coalesce(p_limit, 10), 1), 20)
      ) recent
    ), '[]'::jsonb)
  )
  from public.documents document
  where document.id = p_document_id
    and document.workspace_id = p_workspace_id;
$$;

-- ------------------------------------------------------------
-- 5) Reviewing one suggestion
-- ------------------------------------------------------------

-- Sets one suggestion's state (pending, approved or rejected). Refused for a
-- set that is applied, being applied or out of date.
--
-- Returns { ok: true, set } or { ok: false, code } with code NOT_FOUND,
-- FORBIDDEN, VERSION_CHANGED, SET_APPLIED, SET_BUSY or INVALID_INPUT.
create or replace function public.review_redaction_suggestion(
  p_user_id uuid,
  p_workspace_id uuid,
  p_suggestion_id uuid,
  p_state text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_suggestion record;
  v_set record;
  v_document record;
  v_right text;
begin
  if p_state is null or p_state not in ('pending', 'approved', 'rejected') then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT');
  end if;

  select suggestion.id, suggestion.set_id
  into v_suggestion
  from public.redaction_suggestions suggestion
  where suggestion.id = p_suggestion_id
    and suggestion.workspace_id = p_workspace_id;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  end if;

  select suggestion_set.*
  into v_set
  from public.redaction_suggestion_sets suggestion_set
  where suggestion_set.id = v_suggestion.set_id
  for update;

  select document.id, document.workspace_id, document.data_room_id,
         document.storage_path
  into v_document
  from public.documents document
  where document.id = v_set.document_id
    and document.workspace_id = p_workspace_id;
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

  if v_set.applied_at is not null then
    return jsonb_build_object('ok', false, 'code', 'SET_APPLIED');
  end if;
  if v_set.apply_token is not null
    and v_set.apply_started_at > now() - interval '10 minutes' then
    return jsonb_build_object('ok', false, 'code', 'SET_BUSY');
  end if;
  if public.document_version_ref(v_document.workspace_id, v_document.id, v_document.storage_path)
     <> v_set.version_ref then
    return jsonb_build_object('ok', false, 'code', 'VERSION_CHANGED');
  end if;

  update public.redaction_suggestions suggestion
  set state = p_state,
      reviewed_by = case when p_state = 'pending' then null else p_user_id end,
      reviewed_at = case when p_state = 'pending' then null else now() end,
      updated_at = now()
  where suggestion.id = p_suggestion_id;

  return jsonb_build_object(
    'ok', true,
    'set', public.redaction_suggestion_set_json(v_set.id)
  );
end;
$$;

-- ------------------------------------------------------------
-- 6) Applying a set
-- ------------------------------------------------------------

-- Claims the set for one apply. p_version_ref is the version the person saw;
-- it, the set's version and the document's current version must all agree.
-- At least one suggestion must be approved.
--
-- Returns { ok: true, applyToken, dataRoomId, folderId, storagePath,
-- regions: [{ suggestionId, pageIndex, left, top, width, height }] } or
-- { ok: false, code } with code NOT_FOUND, FORBIDDEN, VERSION_CHANGED,
-- DOCUMENT_DELETING, SET_APPLIED, SET_BUSY or NOTHING_APPROVED.
create or replace function public.claim_redaction_suggestion_apply(
  p_user_id uuid,
  p_workspace_id uuid,
  p_set_id uuid,
  p_version_ref text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_set record;
  v_document record;
  v_right text;
  v_token uuid;
  v_regions jsonb;
begin
  select suggestion_set.*
  into v_set
  from public.redaction_suggestion_sets suggestion_set
  where suggestion_set.id = p_set_id
    and suggestion_set.workspace_id = p_workspace_id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  end if;

  select document.id, document.workspace_id, document.data_room_id,
         document.folder_id, document.storage_path
  into v_document
  from public.documents document
  where document.id = v_set.document_id
    and document.workspace_id = p_workspace_id;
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

  if v_set.applied_at is not null then
    return jsonb_build_object('ok', false, 'code', 'SET_APPLIED');
  end if;
  if v_set.apply_token is not null
    and v_set.apply_started_at > now() - interval '10 minutes' then
    return jsonb_build_object('ok', false, 'code', 'SET_BUSY');
  end if;
  if p_version_ref is null
    or v_set.version_ref <> p_version_ref
    or public.document_version_ref(v_document.workspace_id, v_document.id, v_document.storage_path)
       <> v_set.version_ref then
    return jsonb_build_object('ok', false, 'code', 'VERSION_CHANGED');
  end if;
  if exists (
    select 1
    from public.document_deletion_claims claim
    where claim.workspace_id = p_workspace_id
      and claim.status = 'active'
      and claim.document_ids @> array[v_document.id]
  ) then
    return jsonb_build_object('ok', false, 'code', 'DOCUMENT_DELETING');
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'suggestionId', suggestion.id,
        'pageIndex', suggestion.page_index,
        'left', suggestion.region_left,
        'top', suggestion.region_top,
        'width', suggestion.region_width,
        'height', suggestion.region_height
      )
      order by suggestion.ordinal
    ),
    '[]'::jsonb
  )
  into v_regions
  from public.redaction_suggestions suggestion
  where suggestion.set_id = v_set.id
    and suggestion.state = 'approved';

  if jsonb_array_length(v_regions) = 0 then
    return jsonb_build_object('ok', false, 'code', 'NOTHING_APPROVED');
  end if;

  v_token := gen_random_uuid();
  update public.redaction_suggestion_sets suggestion_set
  set apply_token = v_token,
      apply_started_at = now()
  where suggestion_set.id = v_set.id;

  return jsonb_build_object(
    'ok', true,
    'applyToken', v_token,
    'documentId', v_document.id,
    'dataRoomId', v_document.data_room_id,
    'folderId', v_document.folder_id,
    'storagePath', v_document.storage_path,
    'regions', v_regions
  );
end;
$$;

-- Ends a claimed apply. With p_applied the set becomes applied (final) and
-- records the version reference of the redacted file; without it the claim
-- is released and nothing else changes. False when the token is not the
-- set's current claim.
create or replace function public.finish_redaction_suggestion_apply(
  p_workspace_id uuid,
  p_set_id uuid,
  p_apply_token uuid,
  p_applied boolean,
  p_user_id uuid,
  p_result_version_ref text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  update public.redaction_suggestion_sets suggestion_set
  set apply_token = null,
      apply_started_at = null,
      applied_at = case when p_applied then now() else suggestion_set.applied_at end,
      applied_by = case when p_applied then p_user_id else suggestion_set.applied_by end,
      applied_version_ref = case
        when p_applied then p_result_version_ref
        else suggestion_set.applied_version_ref
      end
  where suggestion_set.id = p_set_id
    and suggestion_set.workspace_id = p_workspace_id
    and suggestion_set.apply_token = p_apply_token;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

-- ------------------------------------------------------------
-- 7) Execute lockdown: service role only
-- ------------------------------------------------------------

revoke execute on function
  public.redaction_suggestion_document_right(uuid, uuid, uuid),
  public.redaction_suggestion_set_json(uuid),
  public.submit_redaction_suggestions(uuid, jsonb, text, uuid, uuid, text, text, text, jsonb),
  public.list_redaction_suggestion_sets(uuid, uuid, integer),
  public.review_redaction_suggestion(uuid, uuid, uuid, text),
  public.claim_redaction_suggestion_apply(uuid, uuid, uuid, text),
  public.finish_redaction_suggestion_apply(uuid, uuid, uuid, boolean, uuid, text)
from public, anon, authenticated;

grant execute on function
  public.redaction_suggestion_document_right(uuid, uuid, uuid),
  public.redaction_suggestion_set_json(uuid),
  public.submit_redaction_suggestions(uuid, jsonb, text, uuid, uuid, text, text, text, jsonb),
  public.list_redaction_suggestion_sets(uuid, uuid, integer),
  public.review_redaction_suggestion(uuid, uuid, uuid, text),
  public.claim_redaction_suggestion_apply(uuid, uuid, uuid, text),
  public.finish_redaction_suggestion_apply(uuid, uuid, uuid, boolean, uuid, text)
to service_role;
