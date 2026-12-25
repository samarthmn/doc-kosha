-- Pre-AI, item 3: server-side link management for an explicit caller.
--
-- Additive only: new functions. No table, policy, trigger or existing
-- function changes. The app keeps its browser path (src/hooks/useLinks.ts,
-- row-level security, links_insert_editor / links_update_editor).
--
-- The server service (src/modules/public-links/server/linkService.ts) calls
-- these through the service role for a caller that may have no session (an
-- API key or a delegated grant). Each function takes the user whose rights
-- apply (p_user_id) and checks them with the item 1 helpers
-- (20261222100000_service_callers.sql), with the same rules as the links
-- policies (0006_data_room_alc_and_membership_access.sql):
--
--   room link      read: user_can_access_data_room   edit: user_can_edit_data_room
--   document link  in a room: the room's helpers; outside rooms:
--                  read: user_can_access_workspace_documents
--                  edit: user_can_edit_workspace_documents
--
-- (The links_select policy lets any member read a document link whose
-- document they can read; the document's own rule is the one above.)
--
--   link_gate_state(link)        the stored settings that decide how hard the
--                                link is to open (no secret), for the
--                                service's weakening check
--   link_service_view(link)      the row without password_hash and
--                                nda_template_snapshot_html, plus
--                                has_password and gate_state
--   user_can_read_link_target / user_can_edit_link_target
--   service_list_links(...)      read one link or a keyset page (created_at, id)
--   service_create_link(...)     one insert, under the explicit audit actor
--   service_update_link(...)     one update, under the explicit audit actor,
--                                only if the gates are still what the
--                                service judged (p_expected_gates)
--   service_disable_link(...)    sets revoked_at, once
--
-- Disabling: the viewer refuses a link whose revoked_at is set, except an
-- open-once link (open_once true), for which revoked_at means "opened once"
-- and the browser that opened it may come back (src/server/
-- publicLinkAvailability.ts, accessResolveOperation.ts revokedOrExpired and
-- otpLinkUnavailability). Disabling therefore also turns open_once off, so
-- resolve, OTP, file, download, ZIP, comments and events all refuse it. A
-- disabled link is revoked_at set with open_once false; the update function
-- refuses to change one, so an update can never re-enable it.
--
-- Writes set the audit actor with set_audit_actor in the same transaction;
-- the links audit trigger then records link.created / link.updated with it.
-- Expected refusals come back as { ok: false, code, message } before
-- anything is written. Everything is security definer with an empty
-- search_path and executable by the service role only.

set search_path = public, auth;

-- ------------------------------------------------------------
-- 1) Views of a link row
-- ------------------------------------------------------------

create or replace function public.link_gate_state(p_link public.links)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'has_password', p_link.password_hash is not null,
    'email_verification', p_link.email_verification,
    'nda_gate', p_link.nda_gate,
    'nda_template_id', p_link.nda_template_id,
    'collect_email_for_analytics', p_link.collect_email_for_analytics,
    -- Fixed text in UTC, whatever the session's time zone.
    'expires_at', case
      when p_link.expires_at is null then null
      else to_char(p_link.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    end,
    'open_once', p_link.open_once,
    'revoked', p_link.revoked_at is not null,
    'can_download', p_link.can_download,
    'apply_watermark', p_link.apply_watermark,
    'watermark_id', p_link.watermark_id,
    'dynamic_watermark_variables', p_link.dynamic_watermark_variables,
    'dynamic_watermark_email', p_link.dynamic_watermark_email,
    'dynamic_watermark_ip', p_link.dynamic_watermark_ip,
    'dynamic_watermark_datetime', p_link.dynamic_watermark_datetime,
    'screenshot_protection', p_link.screenshot_protection
  );
$$;

comment on function public.link_gate_state(public.links) is
  'The settings that decide how hard a link is to open, without any secret (has_password, not the hash). Service role only.';

create or replace function public.link_service_view(p_link public.links)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select (to_jsonb(p_link) - 'password_hash' - 'nda_template_snapshot_html')
    || jsonb_build_object(
      'has_password', p_link.password_hash is not null,
      'gate_state', public.link_gate_state(p_link)
    );
$$;

comment on function public.link_service_view(public.links) is
  'A links row for the link service: never password_hash or nda_template_snapshot_html; has_password and gate_state instead. Service role only.';

-- ------------------------------------------------------------
-- 2) Rights on a link's target
-- ------------------------------------------------------------

create or replace function public.user_can_read_link_target(
  p_user_id uuid,
  p_workspace_id uuid,
  p_document_id uuid,
  p_data_room_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when p_user_id is null or p_workspace_id is null then false
    when p_data_room_id is not null then
      exists (
        select 1
        from public.data_rooms dr
        where dr.id = p_data_room_id
          and dr.workspace_id = p_workspace_id
      )
      and public.user_can_access_data_room(p_user_id, p_data_room_id)
    when p_document_id is not null then
      coalesce(
        (
          select case
            when d.data_room_id is null
              then public.user_can_access_workspace_documents(p_user_id, p_workspace_id)
            else public.user_can_access_data_room(p_user_id, d.data_room_id)
          end
          from public.documents d
          where d.id = p_document_id
            and d.workspace_id = p_workspace_id
        ),
        false
      )
    else false
  end;
$$;

comment on function public.user_can_read_link_target(uuid, uuid, uuid, uuid) is
  'Whether the user may read links on this document or room (the target''s own read rule). False for a target outside the workspace. Service role only.';

create or replace function public.user_can_edit_link_target(
  p_user_id uuid,
  p_workspace_id uuid,
  p_document_id uuid,
  p_data_room_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when p_user_id is null or p_workspace_id is null then false
    when p_data_room_id is not null then
      exists (
        select 1
        from public.data_rooms dr
        where dr.id = p_data_room_id
          and dr.workspace_id = p_workspace_id
      )
      and public.user_can_edit_data_room(p_user_id, p_data_room_id)
    when p_document_id is not null then
      coalesce(
        (
          select case
            when d.data_room_id is null
              then public.user_can_edit_workspace_documents(p_user_id, p_workspace_id)
            else public.user_can_edit_data_room(p_user_id, d.data_room_id)
          end
          from public.documents d
          where d.id = p_document_id
            and d.workspace_id = p_workspace_id
        ),
        false
      )
    else false
  end;
$$;

comment on function public.user_can_edit_link_target(uuid, uuid, uuid, uuid) is
  'Whether the user may create, change or disable links on this document or room (links_insert_editor / links_update_editor for the named user). Service role only.';

-- ------------------------------------------------------------
-- 3) Read: one link, or a keyset page
-- ------------------------------------------------------------

create or replace function public.service_list_links(
  p_user_id uuid,
  p_workspace_id uuid,
  p_link_id uuid default null,
  p_document_id uuid default null,
  p_data_room_id uuid default null,
  p_after_created_at timestamptz default null,
  p_after_id uuid default null,
  p_limit integer default 50
)
returns setof jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select public.link_service_view(l)
  from public.links l
  where l.workspace_id = p_workspace_id
    and (p_link_id is null or l.id = p_link_id)
    and (p_document_id is null or l.document_id = p_document_id)
    and (p_data_room_id is null or l.data_room_id = p_data_room_id)
    and (
      p_after_created_at is null
      or (l.created_at, l.id) > (
        p_after_created_at,
        coalesce(p_after_id, '00000000-0000-0000-0000-000000000000'::uuid)
      )
    )
    and public.user_can_read_link_target(p_user_id, p_workspace_id, l.document_id, l.data_room_id)
  order by l.created_at, l.id
  limit greatest(1, least(coalesce(p_limit, 50), 201));
$$;

comment on function public.service_list_links(uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, integer) is
  'Links the user may read in the workspace, oldest first by (created_at, id), after the given position; at most 201 rows (the service asks for one more than a page). Never a password hash or an NDA snapshot. Service role only.';

-- ------------------------------------------------------------
-- 4) Shared checks for writes
-- ------------------------------------------------------------

-- The actor must be a member acting for itself, or a key or grant reference.
-- set_audit_actor validates the rest of the shape.
create or replace function public.link_service_actor_ok(p_user_id uuid, p_actor jsonb)
returns boolean
language sql
immutable
security definer
set search_path = ''
as $$
  select p_actor is not null
    and jsonb_typeof(p_actor) = 'object'
    and case p_actor->>'type'
      when 'member' then lower(coalesce(p_actor->>'userId', '')) = p_user_id::text
      when 'key' then coalesce(p_actor->>'ref', '') like 'key:%'
      when 'agent' then coalesce(p_actor->>'ref', '') like 'grant:%'
      else false
    end;
$$;

comment on function public.link_service_actor_ok(uuid, jsonb) is
  'Whether a link service actor is a member acting for itself or a key:/grant: reference. Service role only.';

-- ------------------------------------------------------------
-- 5) Create
--
-- p_link holds the columns from normalizeLinkCreateSettings
-- (src/modules/public-links/linkSettings.ts) plus short_code, password_hash
-- (bcrypt, made by the service) and open_once. The function adds
-- workspace_id, created_by (the user), folder_id null, revoked_at null and
-- the NDA snapshot, and checks what the browser path checks: the custom URL
-- is not used in the workspace, the short code is not used anywhere, and the
-- NDA template is the workspace's and not archived. It also checks that a
-- watermark template is the workspace's and that a document is not being
-- deleted.
-- ------------------------------------------------------------

create or replace function public.service_create_link(
  p_user_id uuid,
  p_workspace_id uuid,
  p_actor jsonb,
  p_link jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_document_id uuid;
  v_data_room_id uuid;
  v_nda_gate boolean;
  v_nda_template_id uuid := null;
  v_nda_snapshot text := null;
  v_nda_workspace uuid;
  v_nda_archived timestamptz;
  v_watermark_id uuid;
  v_apply_watermark boolean;
  v_custom_slug text;
  v_short_code text;
  v_row public.links;
  v_constraint text;
begin
  if p_user_id is null or p_workspace_id is null
    or p_link is null or jsonb_typeof(p_link) <> 'object' then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT',
      'message', 'The link settings are not valid.');
  end if;
  if not public.link_service_actor_ok(p_user_id, p_actor) then
    return jsonb_build_object('ok', false, 'code', 'INVALID_ACTOR',
      'message', 'The caller is not valid.');
  end if;

  v_document_id := nullif(p_link->>'document_id', '')::uuid;
  v_data_room_id := nullif(p_link->>'data_room_id', '')::uuid;
  if (v_document_id is null) = (v_data_room_id is null) then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT',
      'message', 'Provide either a document or data room target');
  end if;

  if not public.user_can_read_link_target(p_user_id, p_workspace_id, v_document_id, v_data_room_id) then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND',
      'message', case when v_document_id is not null
        then 'Document not found' else 'Data room not found' end);
  end if;
  if not public.user_can_edit_link_target(p_user_id, p_workspace_id, v_document_id, v_data_room_id) then
    return jsonb_build_object('ok', false, 'code', 'FORBIDDEN',
      'message', 'You cannot share this resource.');
  end if;

  if v_document_id is not null and exists (
    select 1
    from public.document_deletion_claims c
    where c.status = 'active'
      and c.workspace_id = p_workspace_id
      and v_document_id = any(c.document_ids)
  ) then
    return jsonb_build_object('ok', false, 'code', 'DOCUMENT_DELETING',
      'message', 'This document is being deleted.');
  end if;

  v_nda_gate := coalesce((p_link->>'nda_gate')::boolean, false);
  if v_nda_gate then
    v_nda_template_id := nullif(p_link->>'nda_template_id', '')::uuid;
    if v_nda_template_id is null then
      return jsonb_build_object('ok', false, 'code', 'NDA_TEMPLATE_REQUIRED',
        'message', 'NDA template is required when NDA gating is enabled');
    end if;
    select t.body_html, t.workspace_id, t.archived_at
      into v_nda_snapshot, v_nda_workspace, v_nda_archived
    from public.nda_templates t
    where t.id = v_nda_template_id;
    if not found or v_nda_workspace is distinct from p_workspace_id then
      return jsonb_build_object('ok', false, 'code', 'NDA_TEMPLATE_NOT_FOUND',
        'message', 'Selected NDA template not found');
    end if;
    if v_nda_archived is not null then
      return jsonb_build_object('ok', false, 'code', 'NDA_TEMPLATE_ARCHIVED',
        'message', 'Selected NDA template is archived');
    end if;
  end if;

  v_apply_watermark := coalesce((p_link->>'apply_watermark')::boolean, false);
  v_watermark_id := case when v_apply_watermark
    then nullif(p_link->>'watermark_id', '')::uuid end;
  if v_watermark_id is not null and not exists (
    select 1 from public.watermarks w
    where w.id = v_watermark_id and w.workspace_id = p_workspace_id
  ) then
    return jsonb_build_object('ok', false, 'code', 'WATERMARK_NOT_FOUND',
      'message', 'Selected watermark not found');
  end if;

  v_custom_slug := nullif(p_link->>'custom_slug', '');
  if v_custom_slug is not null and exists (
    select 1 from public.links l
    where l.workspace_id = p_workspace_id
      and (l.short_code = v_custom_slug or l.custom_slug = v_custom_slug)
  ) then
    return jsonb_build_object('ok', false, 'code', 'CUSTOM_SLUG_TAKEN',
      'message', 'Custom URL is already in use');
  end if;

  v_short_code := nullif(p_link->>'short_code', '');
  if v_short_code is null then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT',
      'message', 'The link settings are not valid.');
  end if;
  if exists (
    select 1 from public.links l
    where l.short_code = v_short_code or l.custom_slug = v_short_code
  ) then
    return jsonb_build_object('ok', false, 'code', 'SHORT_CODE_TAKEN',
      'message', 'Unable to generate a unique short URL');
  end if;

  perform public.set_audit_actor(p_actor);

  begin
    insert into public.links (
      workspace_id,
      document_id,
      folder_id,
      data_room_id,
      password_hash,
      name,
      short_code,
      custom_slug,
      email_notify,
      expires_at,
      can_download,
      email_verification,
      screenshot_protection,
      apply_watermark,
      watermark_id,
      dynamic_watermark_variables,
      dynamic_watermark_email,
      dynamic_watermark_ip,
      dynamic_watermark_datetime,
      open_once,
      nda_gate,
      nda_template_id,
      nda_template_snapshot_html,
      show_qas,
      curated_qas,
      show_feedback,
      comments_enabled,
      comments_visibility,
      collect_email_for_analytics,
      public_language_override,
      revoked_at,
      created_by
    )
    values (
      p_workspace_id,
      v_document_id,
      null,
      v_data_room_id,
      nullif(p_link->>'password_hash', ''),
      p_link->>'name',
      v_short_code,
      v_custom_slug,
      coalesce((p_link->>'email_notify')::boolean, false),
      nullif(p_link->>'expires_at', '')::timestamptz,
      coalesce((p_link->>'can_download')::boolean, false),
      coalesce((p_link->>'email_verification')::boolean, false),
      coalesce((p_link->>'screenshot_protection')::boolean, true),
      v_apply_watermark,
      v_watermark_id,
      v_apply_watermark and coalesce((p_link->>'dynamic_watermark_variables')::boolean, false),
      v_apply_watermark and coalesce((p_link->>'dynamic_watermark_email')::boolean, false),
      v_apply_watermark and coalesce((p_link->>'dynamic_watermark_ip')::boolean, false),
      v_apply_watermark and coalesce((p_link->>'dynamic_watermark_datetime')::boolean, false),
      coalesce((p_link->>'open_once')::boolean, false),
      v_nda_gate,
      v_nda_template_id,
      v_nda_snapshot,
      coalesce((p_link->>'show_qas')::boolean, false),
      coalesce(p_link->'curated_qas', '[]'::jsonb),
      coalesce((p_link->>'show_feedback')::boolean, true),
      coalesce((p_link->>'comments_enabled')::boolean, false),
      coalesce(nullif(p_link->>'comments_visibility', ''), 'shared'),
      coalesce((p_link->>'collect_email_for_analytics')::boolean, false),
      nullif(p_link->>'public_language_override', ''),
      null,
      p_user_id
    )
    returning * into v_row;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'uq_links_custom_slug' then
      return jsonb_build_object('ok', false, 'code', 'CUSTOM_SLUG_TAKEN',
        'message', 'Custom URL is already in use');
    elsif v_constraint = 'uq_links_short_code' then
      return jsonb_build_object('ok', false, 'code', 'SHORT_CODE_TAKEN',
        'message', 'Unable to generate a unique short URL');
    end if;
    return jsonb_build_object('ok', false, 'code', 'CONFLICT',
      'message', 'The link could not be saved.');
  end;

  return jsonb_build_object('ok', true, 'link', public.link_service_view(v_row));
end;
$$;

comment on function public.service_create_link(uuid, uuid, jsonb, jsonb) is
  'Creates a link for an explicit caller after checking the user''s right to share the target, under the explicit audit actor. Service role only.';

-- ------------------------------------------------------------
-- 6) Update
--
-- p_changes holds only the columns to change (from linkSettings.ts; the
-- service hashes a new password). Changing the target, the workspace, the
-- short code, the creator, revoked_at or the NDA template is not possible
-- here (the NDA template is pinned by trg_prevent_nda_template_change).
-- p_expected_gates is the link_gate_state the service judged the change
-- against; if the stored gates moved since, nothing is written (409), so a
-- weakening check can never be bypassed by a concurrent change.
-- ------------------------------------------------------------

create or replace function public.service_update_link(
  p_user_id uuid,
  p_workspace_id uuid,
  p_actor jsonb,
  p_link_id uuid,
  p_expected_gates jsonb,
  p_changes jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_allowed constant text[] := array[
    'name', 'password_hash', 'custom_slug', 'email_notify', 'expires_at',
    'can_download', 'email_verification', 'screenshot_protection',
    'apply_watermark', 'watermark_id', 'dynamic_watermark_variables',
    'dynamic_watermark_email', 'dynamic_watermark_ip',
    'dynamic_watermark_datetime', 'open_once', 'nda_gate', 'show_qas',
    'curated_qas', 'show_feedback', 'comments_enabled', 'comments_visibility',
    'collect_email_for_analytics', 'public_language_override'
  ];
  v_link public.links;
  v_row public.links;
  v_key text;
  v_custom_slug text;
  v_watermark_id uuid;
  v_constraint text;
begin
  if p_user_id is null or p_workspace_id is null or p_link_id is null
    or p_changes is null or jsonb_typeof(p_changes) <> 'object' then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT',
      'message', 'The link settings are not valid.');
  end if;
  if not public.link_service_actor_ok(p_user_id, p_actor) then
    return jsonb_build_object('ok', false, 'code', 'INVALID_ACTOR',
      'message', 'The caller is not valid.');
  end if;
  for v_key in select jsonb_object_keys(p_changes) loop
    if not (v_key = any(c_allowed)) then
      return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT',
        'message', 'This setting cannot be changed.');
    end if;
  end loop;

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
      'message', 'You cannot change this link.');
  end if;
  if v_link.revoked_at is not null and not v_link.open_once then
    return jsonb_build_object('ok', false, 'code', 'LINK_DISABLED',
      'message', 'This link is disabled and cannot be changed.');
  end if;
  if p_expected_gates is null
    or public.link_gate_state(v_link) is distinct from p_expected_gates then
    return jsonb_build_object('ok', false, 'code', 'LINK_CHANGED',
      'message', 'The link changed while it was being updated. Try again.');
  end if;

  if (p_changes ? 'nda_gate') and coalesce((p_changes->>'nda_gate')::boolean, false)
    and v_link.nda_template_snapshot_html is null then
    return jsonb_build_object('ok', false, 'code', 'NDA_TEMPLATE_REQUIRED',
      'message', 'This link has no NDA template; choose one when creating a link.');
  end if;

  if p_changes ? 'watermark_id' then
    v_watermark_id := nullif(p_changes->>'watermark_id', '')::uuid;
    if v_watermark_id is not null and not exists (
      select 1 from public.watermarks w
      where w.id = v_watermark_id and w.workspace_id = p_workspace_id
    ) then
      return jsonb_build_object('ok', false, 'code', 'WATERMARK_NOT_FOUND',
        'message', 'Selected watermark not found');
    end if;
  end if;

  if p_changes ? 'custom_slug' then
    v_custom_slug := nullif(p_changes->>'custom_slug', '');
    if v_custom_slug is not null and exists (
      select 1 from public.links l
      where l.workspace_id = p_workspace_id
        and l.id <> p_link_id
        and (l.short_code = v_custom_slug or l.custom_slug = v_custom_slug)
    ) then
      return jsonb_build_object('ok', false, 'code', 'CUSTOM_SLUG_TAKEN',
        'message', 'Custom URL is already in use');
    end if;
  end if;

  if p_changes = '{}'::jsonb then
    return jsonb_build_object('ok', true, 'changed', false,
      'link', public.link_service_view(v_link));
  end if;

  perform public.set_audit_actor(p_actor);

  begin
    update public.links l
    set
      name = case when p_changes ? 'name' then p_changes->>'name' else l.name end,
      password_hash = case when p_changes ? 'password_hash'
        then nullif(p_changes->>'password_hash', '') else l.password_hash end,
      custom_slug = case when p_changes ? 'custom_slug' then v_custom_slug else l.custom_slug end,
      email_notify = case when p_changes ? 'email_notify'
        then (p_changes->>'email_notify')::boolean else l.email_notify end,
      expires_at = case when p_changes ? 'expires_at'
        then nullif(p_changes->>'expires_at', '')::timestamptz else l.expires_at end,
      can_download = case when p_changes ? 'can_download'
        then (p_changes->>'can_download')::boolean else l.can_download end,
      email_verification = case when p_changes ? 'email_verification'
        then (p_changes->>'email_verification')::boolean else l.email_verification end,
      screenshot_protection = case when p_changes ? 'screenshot_protection'
        then (p_changes->>'screenshot_protection')::boolean else l.screenshot_protection end,
      apply_watermark = case when p_changes ? 'apply_watermark'
        then (p_changes->>'apply_watermark')::boolean else l.apply_watermark end,
      watermark_id = case when p_changes ? 'watermark_id' then v_watermark_id else l.watermark_id end,
      dynamic_watermark_variables = case when p_changes ? 'dynamic_watermark_variables'
        then (p_changes->>'dynamic_watermark_variables')::boolean else l.dynamic_watermark_variables end,
      dynamic_watermark_email = case when p_changes ? 'dynamic_watermark_email'
        then (p_changes->>'dynamic_watermark_email')::boolean else l.dynamic_watermark_email end,
      dynamic_watermark_ip = case when p_changes ? 'dynamic_watermark_ip'
        then (p_changes->>'dynamic_watermark_ip')::boolean else l.dynamic_watermark_ip end,
      dynamic_watermark_datetime = case when p_changes ? 'dynamic_watermark_datetime'
        then (p_changes->>'dynamic_watermark_datetime')::boolean else l.dynamic_watermark_datetime end,
      open_once = case when p_changes ? 'open_once'
        then (p_changes->>'open_once')::boolean else l.open_once end,
      nda_gate = case when p_changes ? 'nda_gate'
        then (p_changes->>'nda_gate')::boolean else l.nda_gate end,
      show_qas = case when p_changes ? 'show_qas'
        then (p_changes->>'show_qas')::boolean else l.show_qas end,
      curated_qas = case when p_changes ? 'curated_qas'
        then coalesce(p_changes->'curated_qas', '[]'::jsonb) else l.curated_qas end,
      show_feedback = case when p_changes ? 'show_feedback'
        then (p_changes->>'show_feedback')::boolean else l.show_feedback end,
      comments_enabled = case when p_changes ? 'comments_enabled'
        then (p_changes->>'comments_enabled')::boolean else l.comments_enabled end,
      comments_visibility = case when p_changes ? 'comments_visibility'
        then p_changes->>'comments_visibility' else l.comments_visibility end,
      collect_email_for_analytics = case when p_changes ? 'collect_email_for_analytics'
        then (p_changes->>'collect_email_for_analytics')::boolean else l.collect_email_for_analytics end,
      public_language_override = case when p_changes ? 'public_language_override'
        then nullif(p_changes->>'public_language_override', '') else l.public_language_override end
    where l.id = p_link_id
    returning * into v_row;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'uq_links_custom_slug' then
      return jsonb_build_object('ok', false, 'code', 'CUSTOM_SLUG_TAKEN',
        'message', 'Custom URL is already in use');
    end if;
    return jsonb_build_object('ok', false, 'code', 'CONFLICT',
      'message', 'The link could not be saved.');
  end;

  return jsonb_build_object('ok', true, 'changed', true,
    'link', public.link_service_view(v_row));
end;
$$;

comment on function public.service_update_link(uuid, uuid, jsonb, uuid, jsonb, jsonb) is
  'Changes a link''s settings for an explicit caller after checking the user''s right to share its target, only while its gates are still p_expected_gates, under the explicit audit actor. Never re-enables a disabled link. Service role only.';

-- ------------------------------------------------------------
-- 7) Disable
-- ------------------------------------------------------------

create or replace function public.service_disable_link(
  p_user_id uuid,
  p_workspace_id uuid,
  p_actor jsonb,
  p_link_id uuid
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_link public.links;
  v_row public.links;
begin
  if p_user_id is null or p_workspace_id is null or p_link_id is null then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT',
      'message', 'The link is not valid.');
  end if;
  if not public.link_service_actor_ok(p_user_id, p_actor) then
    return jsonb_build_object('ok', false, 'code', 'INVALID_ACTOR',
      'message', 'The caller is not valid.');
  end if;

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
      'message', 'You cannot disable this link.');
  end if;

  -- Already disabled: nothing changes.
  if v_link.revoked_at is not null and not v_link.open_once then
    return jsonb_build_object('ok', true, 'changed', false,
      'link', public.link_service_view(v_link));
  end if;

  perform public.set_audit_actor(p_actor);

  update public.links l
  set revoked_at = now(),
      open_once = false
  where l.id = p_link_id
  returning * into v_row;

  return jsonb_build_object('ok', true, 'changed', true,
    'link', public.link_service_view(v_row));
end;
$$;

comment on function public.service_disable_link(uuid, uuid, jsonb, uuid) is
  'Disables a link for good for an explicit caller: revoked_at set and open_once off, so every viewer route refuses it. Repeating it changes nothing. Service role only.';

-- ------------------------------------------------------------
-- 8) Owner and grants: service role only
-- ------------------------------------------------------------

alter function public.link_gate_state(public.links) owner to postgres;
alter function public.link_service_view(public.links) owner to postgres;
alter function public.user_can_read_link_target(uuid, uuid, uuid, uuid) owner to postgres;
alter function public.user_can_edit_link_target(uuid, uuid, uuid, uuid) owner to postgres;
alter function public.service_list_links(uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, integer) owner to postgres;
alter function public.link_service_actor_ok(uuid, jsonb) owner to postgres;
alter function public.service_create_link(uuid, uuid, jsonb, jsonb) owner to postgres;
alter function public.service_update_link(uuid, uuid, jsonb, uuid, jsonb, jsonb) owner to postgres;
alter function public.service_disable_link(uuid, uuid, jsonb, uuid) owner to postgres;

revoke all on function public.link_gate_state(public.links) from public, anon, authenticated;
revoke all on function public.link_service_view(public.links) from public, anon, authenticated;
revoke all on function public.user_can_read_link_target(uuid, uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.user_can_edit_link_target(uuid, uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.service_list_links(uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, integer) from public, anon, authenticated;
revoke all on function public.link_service_actor_ok(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.service_create_link(uuid, uuid, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.service_update_link(uuid, uuid, jsonb, uuid, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.service_disable_link(uuid, uuid, jsonb, uuid) from public, anon, authenticated;

grant execute on function public.link_gate_state(public.links) to service_role;
grant execute on function public.link_service_view(public.links) to service_role;
grant execute on function public.user_can_read_link_target(uuid, uuid, uuid, uuid) to service_role;
grant execute on function public.user_can_edit_link_target(uuid, uuid, uuid, uuid) to service_role;
grant execute on function public.service_list_links(uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, integer) to service_role;
grant execute on function public.link_service_actor_ok(uuid, jsonb) to service_role;
grant execute on function public.service_create_link(uuid, uuid, jsonb, jsonb) to service_role;
grant execute on function public.service_update_link(uuid, uuid, jsonb, uuid, jsonb, jsonb) to service_role;
grant execute on function public.service_disable_link(uuid, uuid, jsonb, uuid) to service_role;
