-- Sprint 3, task 13: who did what on each audit entry.
--
-- Additive only:
-- - two columns on audit_events with defaults (actor_type, actor_ref) and a
--   backfill of those two columns (no old column changes);
-- - a before-insert fill-in on audit_events, so writers from before this
--   migration (old app versions, record_internal_audit_event) still get a type;
-- - set_audit_actor(actor jsonb): the explicit actor for the current transaction;
-- - a new body for record_audit_event_from_trigger: it writes every old column
--   exactly as before and fills the two new ones (explicit actor, then the
--   signed-in session, then unknown);
-- - audit_event_action(...) and audit_event_resource(...): the action and the
--   affected resource of an entry, from the rules the audit screen applied in
--   the browser before this sprint.

set search_path = public, auth;

-- ------------------------------------------------------------
-- 1) Columns
-- ------------------------------------------------------------

alter table public.audit_events
  add column if not exists actor_type text not null default 'unknown'
    constraint audit_events_actor_type_check
    check (actor_type in ('member', 'viewer', 'key', 'agent', 'system', 'unknown'));

-- A reference, never a credential: a link (link:<uuid>), a key id, an agent
-- name or a system component name. No spaces and no "@", so an email address
-- or a bearer token header cannot land here.
alter table public.audit_events
  add column if not exists actor_ref text
    constraint audit_events_actor_ref_check
    check (actor_ref is null or actor_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$');

comment on column public.audit_events.actor_type is
  'Who made the change: member, viewer, key, agent, system or unknown. Never member without a session or an explicit actor.';
comment on column public.audit_events.actor_ref is
  'Non-secret reference for the actor (link:<id> for a viewer, key id, agent or system component name). Never a credential.';

-- ------------------------------------------------------------
-- 2) Backfill: member where a user id exists, viewer where the comment
--    metadata says so, unknown otherwise.
-- ------------------------------------------------------------

update public.audit_events e
set actor_type = 'viewer',
    actor_ref = case
      when coalesce(e.metadata->>'link_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then 'link:' || lower(e.metadata->>'link_id')
      else null
    end
where e.actor_type = 'unknown'
  and e.actor_user_id is null
  and e.metadata->>'actor_type' = 'viewer';

update public.audit_events e
set actor_type = 'member'
where e.actor_type = 'unknown'
  and e.actor_user_id is not null;

-- ------------------------------------------------------------
-- 3) Fill-in for writers that do not name the actor type
--    (same rule as the backfill). A row that already carries a type other
--    than unknown, or a reference, is left alone.
-- ------------------------------------------------------------

create or replace function public.audit_events_fill_actor()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.actor_type is null then
    new.actor_type := 'unknown';
  end if;

  if new.actor_type = 'unknown' and new.actor_ref is null then
    if new.actor_user_id is null
      and jsonb_typeof(new.metadata) = 'object'
      and new.metadata->>'actor_type' = 'viewer' then
      new.actor_type := 'viewer';
      if coalesce(new.metadata->>'link_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        new.actor_ref := 'link:' || lower(new.metadata->>'link_id');
      end if;
    elsif new.actor_user_id is not null then
      new.actor_type := 'member';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.audit_events_fill_actor() from public, anon, authenticated;
grant execute on function public.audit_events_fill_actor() to service_role;

drop trigger if exists audit_events_fill_actor_trigger on public.audit_events;
create trigger audit_events_fill_actor_trigger
before insert on public.audit_events
for each row execute function public.audit_events_fill_actor();

-- ------------------------------------------------------------
-- 4) set_audit_actor(actor jsonb)
--
-- Accepts the JobActor shape (camelCase keys):
--   { "type": "member"|"viewer"|"key"|"agent"|"system"|"unknown",
--     "userId"?: uuid, "ref"?: text, "linkId"?: uuid, "viewerKey"?: text,
--     "name"?: text, "email"?: text }
-- Rules: member needs userId; key and agent need ref; a viewer without ref
-- gets ref "link:<linkId>". viewerKey is accepted and never stored.
-- null (or JSON null) clears the actor. The setting is transaction-local.
-- ------------------------------------------------------------

create or replace function public.set_audit_actor(actor jsonb)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_ref_re constant text := '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$';
  v_type text;
  v_user_id text := null;
  v_link_id text := null;
  v_ref text := null;
  v_name text := null;
  v_email text := null;
begin
  if actor is null or jsonb_typeof(actor) = 'null' then
    perform set_config('dockosha.audit_actor', '', true);
    return;
  end if;

  if jsonb_typeof(actor) <> 'object' then
    raise exception 'audit actor must be a JSON object' using errcode = '22023';
  end if;

  if coalesce(jsonb_typeof(actor->'type'), 'null') <> 'string' then
    raise exception 'audit actor type is required' using errcode = '22023';
  end if;
  v_type := actor->>'type';
  if v_type not in ('member', 'viewer', 'key', 'agent', 'system', 'unknown') then
    raise exception 'unsupported audit actor type' using errcode = '22023';
  end if;

  if coalesce(jsonb_typeof(actor->'userId'), 'null') <> 'null' then
    if jsonb_typeof(actor->'userId') <> 'string' or (actor->>'userId') !~* v_uuid_re then
      raise exception 'audit actor userId must be a uuid' using errcode = '22023';
    end if;
    v_user_id := lower(actor->>'userId');
  end if;

  if coalesce(jsonb_typeof(actor->'linkId'), 'null') <> 'null' then
    if jsonb_typeof(actor->'linkId') <> 'string' or (actor->>'linkId') !~* v_uuid_re then
      raise exception 'audit actor linkId must be a uuid' using errcode = '22023';
    end if;
    v_link_id := lower(actor->>'linkId');
  end if;

  if coalesce(jsonb_typeof(actor->'ref'), 'null') <> 'null' then
    if jsonb_typeof(actor->'ref') <> 'string' then
      raise exception 'audit actor ref must be text' using errcode = '22023';
    end if;
    v_ref := nullif(trim(both from actor->>'ref'), '');
    if v_ref is not null and v_ref !~ v_ref_re then
      raise exception 'audit actor ref must be a short reference, never a credential' using errcode = '22023';
    end if;
  end if;

  if coalesce(jsonb_typeof(actor->'name'), 'null') <> 'null' then
    if jsonb_typeof(actor->'name') <> 'string' then
      raise exception 'audit actor name must be text' using errcode = '22023';
    end if;
    v_name := nullif(trim(both from actor->>'name'), '');
    if v_name is not null and char_length(v_name) > 200 then
      raise exception 'audit actor name is too long' using errcode = '22023';
    end if;
  end if;

  if coalesce(jsonb_typeof(actor->'email'), 'null') <> 'null' then
    if jsonb_typeof(actor->'email') <> 'string' then
      raise exception 'audit actor email must be text' using errcode = '22023';
    end if;
    v_email := nullif(trim(both from actor->>'email'), '');
    if v_email is not null and char_length(v_email) > 320 then
      raise exception 'audit actor email is too long' using errcode = '22023';
    end if;
  end if;

  if v_type = 'member' then
    if v_user_id is null then
      raise exception 'a member audit actor needs userId' using errcode = '22023';
    end if;
    v_ref := null;
  elsif v_type = 'viewer' then
    v_user_id := null;
    if v_ref is null and v_link_id is not null then
      v_ref := 'link:' || v_link_id;
    end if;
  elsif v_type in ('key', 'agent') then
    if v_ref is null then
      raise exception 'a key or agent audit actor needs ref' using errcode = '22023';
    end if;
    v_user_id := null;
  elsif v_type = 'system' then
    v_user_id := null;
  else
    v_user_id := null;
    v_ref := null;
    v_name := null;
    v_email := null;
  end if;

  perform set_config(
    'dockosha.audit_actor',
    jsonb_strip_nulls(
      jsonb_build_object(
        'type', v_type,
        'userId', v_user_id,
        'ref', v_ref,
        'name', v_name,
        'email', v_email
      )
    )::text,
    true
  );
end;
$$;

comment on function public.set_audit_actor(jsonb) is
  'Sets the explicit audit actor for the current transaction. Service role and server functions only.';

revoke all on function public.set_audit_actor(jsonb) from public, anon, authenticated;
grant execute on function public.set_audit_actor(jsonb) to service_role;

-- ------------------------------------------------------------
-- 5) record_audit_event_from_trigger: same old columns, plus the actor.
--    Body taken from 0010_audit_event_allowlist_and_data_room_access.sql.
-- ------------------------------------------------------------

create or replace function public.record_audit_event_from_trigger()
returns trigger
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_actor_id uuid := auth.uid();
  v_claims jsonb := auth.jwt();
  v_actor_name text := null;
  v_actor_email text := null;
  v_workspace_id uuid := null;
  v_resource_id uuid := null;
  v_data_room_id uuid := null;
  v_document_id uuid := null;
  v_link_id uuid := null;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) else null end;
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) else null end;
  v_new_sanitized jsonb := null;
  v_old_sanitized jsonb := null;
  v_new_title text := null;
  v_old_title text := null;
  v_new_name text := null;
  v_old_name text := null;
  -- Actor (new in Sprint 3).
  v_actor_type text := 'unknown';
  v_actor_ref text := null;
  v_explicit_raw text := null;
  v_explicit jsonb := null;
  v_explicit_type text := null;
  v_explicit_user_id uuid := null;
  v_lookup_name text := null;
  v_lookup_email text := null;
begin
  -- Prefer JWT claims; avoid joins into auth tables inside triggers.
  v_actor_email := nullif(trim(both from coalesce(v_claims->>'email', '')), '');
  v_actor_name := nullif(
    trim(
      both from coalesce(
        v_claims->'user_metadata'->>'full_name',
        v_claims->'user_metadata'->>'name',
        ''
      )
    ),
    ''
  );

  if v_new is not null then
    v_new_sanitized := v_new - 'password_hash' - 'nda_template_snapshot_html';
  end if;
  if v_old is not null then
    v_old_sanitized := v_old - 'password_hash' - 'nda_template_snapshot_html';
  end if;

  case tg_table_name
    when 'documents' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid);
      v_document_id := v_resource_id;
      v_data_room_id := coalesce((v_new->>'data_room_id')::uuid, (v_old->>'data_room_id')::uuid);
      v_new_title := nullif(trim(both from coalesce(v_new->>'title', '')), '');
      v_old_title := nullif(trim(both from coalesce(v_old->>'title', '')), '');
    when 'data_rooms' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid);
      v_data_room_id := v_resource_id;
    when 'folders' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid);
      v_data_room_id := coalesce((v_new->>'data_room_id')::uuid, (v_old->>'data_room_id')::uuid);
      v_new_name := nullif(trim(both from coalesce(v_new->>'name', '')), '');
      v_old_name := nullif(trim(both from coalesce(v_old->>'name', '')), '');
    when 'data_room_documents' then
      v_data_room_id := coalesce((v_new->>'data_room_id')::uuid, (v_old->>'data_room_id')::uuid);
      v_document_id := coalesce((v_new->>'document_id')::uuid, (v_old->>'document_id')::uuid);
      v_resource_id := v_data_room_id;
      select dr.workspace_id into v_workspace_id
      from public.data_rooms dr
      where dr.id = v_data_room_id;
    when 'links' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid);
      v_document_id := coalesce((v_new->>'document_id')::uuid, (v_old->>'document_id')::uuid);
      v_data_room_id := coalesce((v_new->>'data_room_id')::uuid, (v_old->>'data_room_id')::uuid);
    when 'data_room_members' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_data_room_id := coalesce((v_new->>'data_room_id')::uuid, (v_old->>'data_room_id')::uuid);
      v_resource_id := v_data_room_id;
    when 'link_allowed_emails' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_link_id := coalesce((v_new->>'link_id')::uuid, (v_old->>'link_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid, v_link_id);
    when 'link_blocked_emails' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_link_id := coalesce((v_new->>'link_id')::uuid, (v_old->>'link_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid, v_link_id);
    when 'link_allowed_groups' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_link_id := coalesce((v_new->>'link_id')::uuid, (v_old->>'link_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid, v_link_id);
    when 'link_blocked_groups' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_link_id := coalesce((v_new->>'link_id')::uuid, (v_old->>'link_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid, v_link_id);
    when 'workspace_user_groups' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid);
    when 'workspace_user_group_emails' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid, (v_new->>'group_id')::uuid, (v_old->>'group_id')::uuid);
    when 'link_presets' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid);
    when 'link_preset_allowed_emails' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid, (v_new->>'preset_id')::uuid, (v_old->>'preset_id')::uuid);
    when 'link_preset_blocked_emails' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid, (v_new->>'preset_id')::uuid, (v_old->>'preset_id')::uuid);
    when 'link_preset_allowed_groups' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid, (v_new->>'preset_id')::uuid, (v_old->>'preset_id')::uuid);
    when 'link_preset_blocked_groups' then
      v_workspace_id := coalesce((v_new->>'workspace_id')::uuid, (v_old->>'workspace_id')::uuid);
      v_resource_id := coalesce((v_new->>'id')::uuid, (v_old->>'id')::uuid, (v_new->>'preset_id')::uuid, (v_old->>'preset_id')::uuid);
    else
      return coalesce(new, old);
  end case;

  if v_link_id is not null then
    select l.document_id, l.data_room_id
      into v_document_id, v_data_room_id
    from public.links l
    where l.id = v_link_id;
  end if;

  if v_workspace_id is null then
    return coalesce(new, old);
  end if;

  -- ------------------------------------------------------------
  -- Allowlist filtering (product-defined)
  -- ------------------------------------------------------------
  if tg_table_name = 'documents' then
    -- Upload / delete always logged; rename logged as title-only change.
    if tg_op = 'UPDATE' then
      if v_new_title is distinct from v_old_title then
        null;
      else
        return coalesce(new, old);
      end if;
    end if;
  elsif tg_table_name = 'data_rooms' then
    -- Record data-room creation only (not rename/delete).
    if tg_op <> 'INSERT' then
      return coalesce(new, old);
    end if;
  elsif tg_table_name = 'links' then
    -- Link create/update/delete (document + data room).
    null;
  elsif tg_table_name = 'data_room_documents' then
    -- Upload/delete document inside a data room.
    if tg_op not in ('INSERT', 'DELETE') then
      return coalesce(new, old);
    end if;
  elsif tg_table_name = 'folders' then
    -- Only data-room folders (not workspace document library folders).
    if v_data_room_id is null then
      return coalesce(new, old);
    end if;
    if tg_op = 'UPDATE' then
      if v_new_name is distinct from v_old_name then
        null;
      else
        return coalesce(new, old);
      end if;
    end if;
  elsif tg_table_name = 'data_room_members' then
    -- Access giving/revoke only.
    if tg_op not in ('INSERT', 'DELETE') then
      return coalesce(new, old);
    end if;
  else
    -- Everything else is no longer considered part of the internal audit log.
    return coalesce(new, old);
  end if;

  -- Critical safety: never allow FK constraints on audit_events to block mutations.
  -- Only needed on DELETE (for non-DELETE the referenced row should exist).
  if tg_op = 'DELETE' then
    if v_data_room_id is not null then
      perform 1 from public.data_rooms dr where dr.id = v_data_room_id;
      if not found then
        v_data_room_id := null;
      end if;
    end if;
    if v_document_id is not null then
      perform 1 from public.documents d where d.id = v_document_id;
      if not found then
        v_document_id := null;
      end if;
    end if;
  end if;

  -- ------------------------------------------------------------
  -- Actor: explicit actor (set_audit_actor), then the signed-in session,
  -- then unknown. A write without a session is never attributed to a member
  -- unless the server named that member explicitly. A signed-in session can
  -- only name itself as the explicit actor.
  -- Nothing here may break the write: a malformed setting is ignored.
  -- ------------------------------------------------------------
  v_explicit_raw := nullif(current_setting('dockosha.audit_actor', true), '');
  if v_explicit_raw is not null then
    begin
      v_explicit := v_explicit_raw::jsonb;
    exception when others then
      v_explicit := null;
    end;
  end if;

  if v_explicit is not null and jsonb_typeof(v_explicit) = 'object' then
    v_explicit_type := v_explicit->>'type';
    if coalesce(v_explicit->>'userId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      v_explicit_user_id := (v_explicit->>'userId')::uuid;
    end if;

    if v_explicit_type is null
      or v_explicit_type not in ('member', 'viewer', 'key', 'agent', 'system', 'unknown')
      or (v_explicit_type = 'member' and v_explicit_user_id is null) then
      v_explicit_type := null;
    end if;

    if v_explicit_type is not null
      and v_actor_id is not null
      and not (v_explicit_type = 'member' and v_explicit_user_id = v_actor_id) then
      v_explicit_type := null;
    end if;
  end if;

  if v_explicit_type is not null then
    v_actor_type := v_explicit_type;

    if v_explicit_type = 'member' then
      if v_actor_id is null then
        -- A queued or server-side action that keeps the member who started it.
        select nullif(trim(both from coalesce(p.full_name, '')), ''), u.email
          into v_lookup_name, v_lookup_email
        from auth.users u
        left join public.profiles p on p.id = u.id
        where u.id = v_explicit_user_id;

        if found then
          v_actor_id := v_explicit_user_id;
          v_actor_name := coalesce(nullif(trim(both from coalesce(v_explicit->>'name', '')), ''), v_lookup_name);
          v_actor_email := coalesce(nullif(trim(both from coalesce(v_explicit->>'email', '')), ''), v_lookup_email);
        else
          -- The named member no longer exists: say so honestly.
          v_actor_type := 'unknown';
          v_actor_name := null;
          v_actor_email := null;
        end if;
      end if;
      -- Same member as the session: keep the session's columns as before.
    elsif v_explicit_type = 'unknown' then
      v_actor_name := null;
      v_actor_email := null;
    else
      -- viewer, key, agent or system: never a member's user id.
      v_actor_id := null;
      v_actor_name := left(nullif(trim(both from coalesce(v_explicit->>'name', '')), ''), 200);
      v_actor_email := left(nullif(trim(both from coalesce(v_explicit->>'email', '')), ''), 320);
      v_actor_ref := nullif(trim(both from coalesce(v_explicit->>'ref', '')), '');
      if v_actor_ref is not null and v_actor_ref !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$' then
        v_actor_ref := null;
      end if;
    end if;
  elsif v_actor_id is not null then
    v_actor_type := 'member';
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
    v_workspace_id,
    v_actor_id,
    v_actor_name,
    v_actor_email,
    lower(tg_op),
    tg_table_name,
    v_resource_id,
    v_data_room_id,
    v_document_id,
    jsonb_strip_nulls(
      jsonb_build_object(
        'table', tg_table_name,
        'operation', lower(tg_op),
        'new', v_new_sanitized,
        'old', v_old_sanitized
      )
    ),
    v_actor_type,
    v_actor_ref
  );

  return coalesce(new, old);
end;
$$;

-- Same lockdown as before (20260807150000_lock_down_security_definer_execution.sql).
revoke all on function public.record_audit_event_from_trigger() from public, anon, authenticated;
grant execute on function public.record_audit_event_from_trigger() to service_role;

-- ------------------------------------------------------------
-- 6) audit_event_action(event_type, resource_type, metadata)
--
-- One stable action key per entry. Mirrors formatEventLabel in
-- InternalAuditLogSection.tsx (before Sprint 3):
--   documents insert/update/delete      -> document.uploaded / document.renamed / document.deleted
--   data_rooms insert                   -> data_room.created
--   data_room_documents insert/delete   -> document.uploaded / document.deleted
--   folders insert/update/delete        -> folder.created / folder.renamed / folder.deleted
--   links insert/update/delete          -> link.created / link.updated / link.deleted
--   data_room_members insert/delete     -> room_access.granted / room_access.revoked
--   document_viewed                     -> document.viewed
--   document_downloaded                 -> document.downloaded
--   data_room_opened                    -> data_room.opened
--   data_room_zip_downloaded            -> data_room.zip_downloaded
--   comment_thread_created              -> comment_thread.created
--   comment_reply_sent                  -> comment_thread.replied
--   comment_thread_resolved             -> comment_thread.resolved
--   comment_thread_unresolved           -> comment_thread.reopened
--   any other insert/update/delete      -> <resource without trailing s>.created|updated|deleted
--   anything else                       -> <resource>.<event_type>
-- resource_type "document", "data_room" and "link" count as "documents",
-- "data_rooms" and "links", as on the screen.
-- ------------------------------------------------------------

create or replace function public.audit_event_action(
  p_event_type text,
  p_resource_type text,
  p_metadata jsonb
)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  v_event text := lower(trim(both from coalesce(p_event_type, '')));
  v_resource text := lower(
    trim(
      both from coalesce(
        nullif(trim(both from coalesce(p_resource_type, '')), ''),
        case when jsonb_typeof(p_metadata) = 'object' then p_metadata->>'table' end,
        ''
      )
    )
  );
  v_subject text;
begin
  v_resource := case v_resource
    when 'document' then 'documents'
    when 'data_room' then 'data_rooms'
    when 'link' then 'links'
    else v_resource
  end;

  if v_resource = 'documents' then
    if v_event = 'insert' then return 'document.uploaded'; end if;
    if v_event = 'update' then return 'document.renamed'; end if;
    if v_event = 'delete' then return 'document.deleted'; end if;
  elsif v_resource = 'data_rooms' then
    if v_event = 'insert' then return 'data_room.created'; end if;
  elsif v_resource = 'data_room_documents' then
    if v_event = 'insert' then return 'document.uploaded'; end if;
    if v_event = 'delete' then return 'document.deleted'; end if;
  elsif v_resource = 'folders' then
    if v_event = 'insert' then return 'folder.created'; end if;
    if v_event = 'update' then return 'folder.renamed'; end if;
    if v_event = 'delete' then return 'folder.deleted'; end if;
  elsif v_resource = 'links' then
    if v_event = 'insert' then return 'link.created'; end if;
    if v_event = 'update' then return 'link.updated'; end if;
    if v_event = 'delete' then return 'link.deleted'; end if;
  elsif v_resource = 'data_room_members' then
    if v_event = 'insert' then return 'room_access.granted'; end if;
    if v_event = 'delete' then return 'room_access.revoked'; end if;
  end if;

  case v_event
    when 'document_viewed' then return 'document.viewed';
    when 'document_downloaded' then return 'document.downloaded';
    when 'data_room_opened' then return 'data_room.opened';
    when 'data_room_zip_downloaded' then return 'data_room.zip_downloaded';
    when 'comment_thread_created' then return 'comment_thread.created';
    when 'comment_reply_sent' then return 'comment_thread.replied';
    when 'comment_thread_resolved' then return 'comment_thread.resolved';
    when 'comment_thread_unresolved' then return 'comment_thread.reopened';
    else null;
  end case;

  if v_event in ('insert', 'update', 'delete') then
    v_subject := coalesce(nullif(regexp_replace(v_resource, 's$', ''), ''), 'resource');
    return v_subject || '.' || case v_event
      when 'insert' then 'created'
      when 'update' then 'updated'
      else 'deleted'
    end;
  end if;

  return coalesce(nullif(v_resource, ''), 'resource') || '.' || coalesce(nullif(v_event, ''), 'event');
end;
$$;

comment on function public.audit_event_action(text, text, jsonb) is
  'Stable action key for an audit entry (for example document.uploaded). Same rules the audit screen applied before Sprint 3.';

revoke all on function public.audit_event_action(text, text, jsonb) from public, anon;
grant execute on function public.audit_event_action(text, text, jsonb) to authenticated, service_role;

-- ------------------------------------------------------------
-- 7) audit_event_resource(...)
--
-- The affected resource of an entry:
--   resource_kind: document, folder, data_room, link, room_access,
--                  comment_thread, comment (null for entries outside the
--                  audit allowlist, such as user groups or link presets)
--   resource_name: the name saved with the entry first (trigger snapshot
--                  title/name, comment preview), then the current row in the
--                  same workspace, else '' (the screen shows "Deleted <kind>")
--   resource_id:   the affected row's id
-- Runs with the caller's rights: current names come only from rows the
-- caller can already read, and only from p_workspace_id.
-- ------------------------------------------------------------

create or replace function public.audit_event_resource(
  p_workspace_id uuid,
  p_event_type text,
  p_resource_type text,
  p_resource_id uuid,
  p_document_id uuid,
  p_data_room_id uuid,
  p_metadata jsonb
)
returns table (
  resource_kind text,
  resource_name text,
  resource_id uuid
)
language plpgsql
stable
set search_path = public
as $$
declare
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_meta jsonb := case when jsonb_typeof(p_metadata) = 'object' then p_metadata else '{}'::jsonb end;
  v_is_trigger boolean := false;
  v_new jsonb := null;
  v_old jsonb := null;
  v_snapshot jsonb := null;
  v_resource text;
  v_kind text := null;
  v_id uuid := p_resource_id;
  v_entry_name text := null;
  v_current_name text := null;
  v_text text := null;
begin
  v_resource := lower(
    trim(
      both from coalesce(
        nullif(trim(both from coalesce(p_resource_type, '')), ''),
        v_meta->>'table',
        ''
      )
    )
  );
  v_resource := case v_resource
    when 'document' then 'documents'
    when 'data_room' then 'data_rooms'
    when 'link' then 'links'
    else v_resource
  end;

  -- Trigger entries carry the row snapshot (same test as the screen).
  v_is_trigger := (v_meta ? 'table') or (v_meta ? 'operation');
  if v_is_trigger then
    if jsonb_typeof(v_meta->'new') = 'object' then
      v_new := v_meta->'new';
    end if;
    if jsonb_typeof(v_meta->'old') = 'object' then
      v_old := v_meta->'old';
    end if;
    v_snapshot := coalesce(v_new, v_old);
    if v_snapshot is not null then
      if jsonb_typeof(v_snapshot->'name') = 'string' then
        v_entry_name := nullif(trim(both from v_snapshot->>'name'), '');
      end if;
      if v_entry_name is null and jsonb_typeof(v_snapshot->'title') = 'string' then
        v_entry_name := nullif(trim(both from v_snapshot->>'title'), '');
      end if;
    end if;
  end if;

  if v_resource = 'documents' then
    v_kind := 'document';
    v_id := coalesce(p_resource_id, p_document_id);
    select coalesce(nullif(trim(both from d.title), ''), 'Untitled')
      into v_current_name
    from public.documents d
    where d.id = v_id
      and d.workspace_id = p_workspace_id;

  elsif v_resource = 'data_room_documents' then
    v_kind := 'document';
    v_text := coalesce(v_new->>'document_id', v_old->>'document_id');
    v_id := coalesce(
      case when coalesce(v_text, '') ~* v_uuid_re then v_text::uuid end,
      p_document_id
    );
    select coalesce(nullif(trim(both from d.title), ''), 'Untitled')
      into v_current_name
    from public.documents d
    where d.id = v_id
      and d.workspace_id = p_workspace_id;

  elsif v_resource = 'data_rooms' then
    v_kind := 'data_room';
    v_id := coalesce(p_resource_id, p_data_room_id);
    select coalesce(nullif(trim(both from dr.name), ''), 'Untitled')
      into v_current_name
    from public.data_rooms dr
    where dr.id = v_id
      and dr.workspace_id = p_workspace_id;

  elsif v_resource = 'folders' then
    v_kind := 'folder';
    select coalesce(nullif(trim(both from f.name), ''), 'Untitled')
      into v_current_name
    from public.folders f
    where f.id = v_id
      and f.workspace_id = p_workspace_id;

  elsif v_resource = 'links' then
    v_kind := 'link';
    select coalesce(nullif(trim(both from l.name), ''), 'Untitled')
      into v_current_name
    from public.links l
    where l.id = v_id
      and l.workspace_id = p_workspace_id;

  elsif v_resource in ('link_allowed_emails', 'link_blocked_emails', 'link_allowed_groups', 'link_blocked_groups') then
    -- Older entries for a link's access rules: the link is the resource.
    v_kind := 'link';
    v_entry_name := null;
    v_text := coalesce(v_new->>'link_id', v_old->>'link_id');
    v_id := case when coalesce(v_text, '') ~* v_uuid_re then v_text::uuid else p_resource_id end;
    select coalesce(nullif(trim(both from l.name), ''), 'Untitled')
      into v_current_name
    from public.links l
    where l.id = v_id
      and l.workspace_id = p_workspace_id;

  elsif v_resource = 'data_room_members' then
    v_kind := 'room_access';
    v_entry_name := null;
    v_id := coalesce(p_resource_id, p_data_room_id);
    select coalesce(nullif(trim(both from dr.name), ''), 'Untitled')
      into v_current_name
    from public.data_rooms dr
    where dr.id = v_id
      and dr.workspace_id = p_workspace_id;

  elsif v_resource = 'comment_threads' then
    v_kind := 'comment_thread';
    v_text := v_meta->>'thread_id';
    v_id := coalesce(
      p_resource_id,
      case when coalesce(v_text, '') ~* v_uuid_re then v_text::uuid end
    );
    v_entry_name := coalesce(
      case when jsonb_typeof(v_meta->'body_preview') = 'string'
        then nullif(trim(both from v_meta->>'body_preview'), '') end,
      case when jsonb_typeof(v_meta->'quote') = 'string'
        then nullif(trim(both from v_meta->>'quote'), '') end
    );
    select trim(both from m.body)
      into v_current_name
    from public.comment_messages m
    where m.thread_id = v_id
      and m.workspace_id = p_workspace_id
      and m.state = 'active'
      and m.deleted_at is null
    order by m.created_at, m.id
    limit 1;

  elsif v_resource = 'comment_messages' then
    v_kind := 'comment';
    v_text := v_meta->>'message_id';
    v_id := coalesce(
      p_resource_id,
      case when coalesce(v_text, '') ~* v_uuid_re then v_text::uuid end
    );
    v_entry_name := case when jsonb_typeof(v_meta->'body_preview') = 'string'
      then nullif(trim(both from v_meta->>'body_preview'), '') end;
    select trim(both from m.body)
      into v_current_name
    from public.comment_messages m
    where m.id = v_id
      and m.workspace_id = p_workspace_id
      and m.state = 'active'
      and m.deleted_at is null;

  else
    -- Outside the audit allowlist (user groups, link presets, ...).
    v_kind := null;
  end if;

  -- Comment text read from the current row is shortened like the saved preview.
  if v_kind in ('comment_thread', 'comment') and v_current_name is not null then
    v_current_name := nullif(v_current_name, '');
    if v_current_name is not null and char_length(v_current_name) > 280 then
      v_current_name := left(v_current_name, 279) || '…';
    end if;
  end if;

  resource_kind := v_kind;
  resource_name := coalesce(v_entry_name, v_current_name, '');
  resource_id := v_id;
  return next;
end;
$$;

comment on function public.audit_event_resource(uuid, text, text, uuid, uuid, uuid, jsonb) is
  'Affected resource of an audit entry: kind, name (saved with the entry first, then the current row in the same workspace, else empty) and id. Runs with the caller''s rights.';

revoke all on function public.audit_event_resource(uuid, text, text, uuid, uuid, uuid, jsonb) from public, anon;
grant execute on function public.audit_event_resource(uuid, text, text, uuid, uuid, uuid, jsonb) to authenticated, service_role;
