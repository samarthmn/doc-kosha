-- Reviewing all redaction suggestions of one kind at once, and the request
-- key in the JSON of a set.
--
-- Additive only: one new function and one more key in the JSON of a set.
-- Needs 20261222100700_redaction_suggestions.sql and
-- 20261227100400_ai_redaction_suggestions.sql. The app of the release before
-- keeps working on it: it ignores the new key, and
-- review_redaction_suggestion stays as it is.
--
-- 1. redaction_suggestion_set_json also answers requestKey, so a screen that
--    submitted suggestions finds its own set again.
-- 2. review_redaction_suggestion_kind sets the state of every suggestion with
--    the same label in one set, in one step, with the checks of
--    review_redaction_suggestion.

-- ------------------------------------------------------------
-- 1) One set as JSON, now with its request key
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
    'requestKey', suggestion_set.request_key,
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
-- 2) Reviewing all suggestions of one kind
-- ------------------------------------------------------------

-- Sets the state (pending, approved or rejected) of every suggestion of the
-- set whose label is p_label. Refused for a set that is applied, being
-- applied or out of date, as for a single suggestion. A suggestion that
-- already has the state keeps who reviewed it and when.
--
-- Returns { ok: true, set } or { ok: false, code } with code NOT_FOUND (also
-- for a label the set does not have), FORBIDDEN, VERSION_CHANGED,
-- SET_APPLIED, SET_BUSY or INVALID_INPUT.
create or replace function public.review_redaction_suggestion_kind(
  p_user_id uuid,
  p_workspace_id uuid,
  p_set_id uuid,
  p_label text,
  p_state text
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
begin
  if p_state is null or p_state not in ('pending', 'approved', 'rejected')
    or p_label is null then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT');
  end if;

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
  elsif v_right is distinct from 'edit' then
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

  if not exists (
    select 1
    from public.redaction_suggestions suggestion
    where suggestion.set_id = v_set.id
      and suggestion.label = p_label
  ) then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  end if;

  update public.redaction_suggestions suggestion
  set state = p_state,
      reviewed_by = case when p_state = 'pending' then null else p_user_id end,
      reviewed_at = case when p_state = 'pending' then null else now() end,
      updated_at = now()
  where suggestion.set_id = v_set.id
    and suggestion.label = p_label
    and suggestion.state <> p_state;

  return jsonb_build_object(
    'ok', true,
    'set', public.redaction_suggestion_set_json(v_set.id)
  );
end;
$$;

comment on function public.review_redaction_suggestion_kind(uuid, uuid, uuid, text, text) is
  'Approves, rejects or resets every suggestion with one label in one set, with the checks of review_redaction_suggestion. Service role only.';

-- ------------------------------------------------------------
-- 3) Execute lockdown: service role only
-- ------------------------------------------------------------

revoke execute on function
  public.redaction_suggestion_set_json(uuid),
  public.review_redaction_suggestion_kind(uuid, uuid, uuid, text, text)
from public, anon, authenticated;

grant execute on function
  public.redaction_suggestion_set_json(uuid),
  public.review_redaction_suggestion_kind(uuid, uuid, uuid, text, text)
to service_role;
