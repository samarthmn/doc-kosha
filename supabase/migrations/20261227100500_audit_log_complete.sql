-- The owner's audit log is complete: every entry names who made the change,
-- and the log of the whole workspace shows moves, library folders, viewer
-- lists of links and the add-on's own entries.
--
-- 1) Names. A member is shown by the name of their profile in every entry,
--    whichever way it was written, and a connected agent by its own name, as
--    keys already are. Old member entries without a name are filled once.
-- 2) The audit trigger also writes what a member does in the app: moving a
--    file or folder, and folders of the document library. It no longer writes
--    "renamed" when the title came with a new file.
-- 3) replace_link_allowlist_rules and replace_link_alc_rules write one entry
--    with what was added and removed.
-- 4) audit_event_action, audit_event_resource and audit_event_is_listed know
--    these entries and those of the add-on, and leave out the update that
--    using up an open-once link makes.
-- 5) list_workspace_audit_events and list_workspace_audit_actors: the same
--    pages and actors as for a document or room, for the whole workspace.
-- 6) accept_workspace_invite: an accepted invitation in one step, with the
--    person who accepted it as the actor.
-- 7) delete_data_room_for_member: delete_data_room_cascade with the person who
--    deletes the room as the actor of everything that goes with it. The log of
--    the whole workspace shows those entries for the first time.
--
-- Additive for stored data: only empty names are filled. Existing functions
-- keep their signatures and grants. Each new body is the last one (named
-- above it) plus the change described here. record_audit_event_from_trigger
-- starts from 20261227100000_workspace_deletion.sql.

-- ------------------------------------------------------------
-- 1) Names
-- ------------------------------------------------------------

-- Before (20261218100100_audit_actor.sql): the type only. Now also the name.
-- Runs with the owner's rights, because it reads auth.users.
create or replace function public.audit_events_fill_actor()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text;
  v_email text;
  v_explicit jsonb;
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

  new.actor_name := nullif(btrim(coalesce(new.actor_name, '')), '');
  new.actor_email := nullif(btrim(coalesce(new.actor_email, '')), '');

  if new.actor_type = 'member' and new.actor_user_id is not null then
    select nullif(btrim(coalesce(p.full_name, '')), ''), nullif(btrim(coalesce(u.email, '')), '')
      into v_name, v_email
    from auth.users u
    left join public.profiles p on p.id = u.id
    where u.id = new.actor_user_id;
    if found then
      new.actor_name := coalesce(v_name, new.actor_name);
      new.actor_email := coalesce(new.actor_email, v_email);
    end if;
  elsif new.actor_type in ('key', 'agent') and new.actor_name is null and new.actor_ref is not null then
    -- A writer that left the name out, after it set the actor for the
    -- transaction. A malformed setting is ignored: nothing here may break the
    -- change that is being recorded.
    begin
      v_explicit := nullif(current_setting('dockosha.audit_actor', true), '')::jsonb;
    exception when others then
      v_explicit := null;
    end;
    if v_explicit->>'type' = new.actor_type and v_explicit->>'ref' = new.actor_ref then
      new.actor_name := public.audit_key_actor_name(v_explicit);
    end if;
  end if;

  return new;
end;
$$;

alter function public.audit_events_fill_actor() owner to postgres;
revoke all on function public.audit_events_fill_actor() from public, anon, authenticated;
grant execute on function public.audit_events_fill_actor() to service_role;

update public.audit_events e
set actor_name = btrim(p.full_name)
from public.profiles p
where e.actor_type = 'member'
  and p.id = e.actor_user_id
  and nullif(btrim(coalesce(e.actor_name, '')), '') is null
  and nullif(btrim(coalesce(p.full_name, '')), '') is not null;

comment on function public.audit_key_actor_name(jsonb) is
  'The display name in a key or agent audit actor, or null. Service role only.';

-- Where a file or folder was moved from and to: the folders' names at that
-- moment, "" for the top level.
create or replace function public.audit_move_folders(
  p_table text,
  p_old jsonb,
  p_new jsonb
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'from_folder', coalesce(
      (select f.name from public.folders f where f.id = (p_old->>k.key)::uuid), ''
    ),
    'to_folder', coalesce(
      (select f.name from public.folders f where f.id = (p_new->>k.key)::uuid), ''
    )
  )
  from (
    select case when p_table = 'folders' then 'parent_folder_id' else 'folder_id' end as key
  ) k;
$$;

comment on function public.audit_move_folders(text, jsonb, jsonb) is
  'The names of the folders a moved file or folder left and entered, for its audit entry. Called by the audit functions only.';

alter function public.audit_move_folders(text, jsonb, jsonb) owner to postgres;
revoke all on function public.audit_move_folders(text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.audit_move_folders(text, jsonb, jsonb) to service_role;

-- Before: 20261222100900_audit_key_actor_name.sql. Now an agent keeps its name
-- too, and a move names its folders.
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
    v_name := public.audit_key_actor_name(p_actor);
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
    ) || case when p_change = 'move'
      then public.audit_move_folders(p_table, p_old, p_new)
      else '{}'::jsonb
    end,
    v_type,
    v_ref
  );
end;
$$;

alter function public.organize_record_audit_event(jsonb, uuid, text, text, text, uuid, uuid, uuid, jsonb, jsonb) owner to postgres;
revoke all on function public.organize_record_audit_event(jsonb, uuid, text, text, text, uuid, uuid, uuid, jsonb, jsonb) from public, anon, authenticated;

-- Before: 20261222100900_audit_key_actor_name.sql. Now with an agent's name.
create or replace function public.service_caller_audit_actor(
  p_user_id uuid,
  p_actor jsonb
)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  c_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  c_key_ref_re constant text := '^key:[A-Za-z0-9][A-Za-z0-9._-]{0,195}$';
  c_grant_ref_re constant text := '^grant:[A-Za-z0-9][A-Za-z0-9._-]{0,193}$';
begin
  if p_user_id is null
    or p_actor is null
    or jsonb_typeof(p_actor) <> 'object'
    or coalesce(jsonb_typeof(p_actor->'type'), 'null') <> 'string' then
    return null;
  end if;

  if p_actor->>'type' = 'member' then
    if coalesce(jsonb_typeof(p_actor->'userId'), 'null') <> 'string'
      or (p_actor->>'userId') !~* c_uuid_re then
      return null;
    end if;
    -- Cast only once the text is known to be a uuid.
    if lower(p_actor->>'userId')::uuid <> p_user_id then
      return null;
    end if;
    return jsonb_build_object('type', 'member', 'userId', p_user_id::text);
  end if;

  if p_actor->>'type' = 'key' then
    if coalesce(jsonb_typeof(p_actor->'ref'), 'null') <> 'string'
      or (p_actor->>'ref') !~ c_key_ref_re then
      return null;
    end if;
    return jsonb_strip_nulls(
      jsonb_build_object(
        'type', 'key',
        'ref', p_actor->>'ref',
        'name', public.audit_key_actor_name(p_actor)
      )
    );
  end if;

  if p_actor->>'type' = 'agent' then
    if coalesce(jsonb_typeof(p_actor->'ref'), 'null') <> 'string'
      or (p_actor->>'ref') !~ c_grant_ref_re then
      return null;
    end if;
    return jsonb_strip_nulls(
      jsonb_build_object(
        'type', 'agent',
        'ref', p_actor->>'ref',
        'name', public.audit_key_actor_name(p_actor)
      )
    );
  end if;

  return null;
end;
$$;

alter function public.service_caller_audit_actor(uuid, jsonb) owner to postgres;
revoke all on function public.service_caller_audit_actor(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.service_caller_audit_actor(uuid, jsonb) to service_role;

-- ------------------------------------------------------------
-- 2) The audit trigger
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
  -- Actor.
  v_actor_type text := 'unknown';
  v_actor_ref text := null;
  v_explicit_raw text := null;
  v_explicit jsonb := null;
  v_explicit_type text := null;
  v_explicit_user_id uuid := null;
  v_lookup_name text := null;
  v_lookup_email text := null;
  -- A change made in the app (or in a member's name by the deletion
  -- functions). The functions for keys and agents have no session and write
  -- their own entries for moves and for folders outside rooms.
  v_in_session boolean := auth.uid() is not null;
  v_moved boolean := false;
  -- One entry for each: null is the change of the row itself.
  v_changes text[] := array[null]::text[];
  v_change text;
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
      v_moved := tg_op = 'UPDATE' and (
        v_new->>'folder_id' is distinct from v_old->>'folder_id'
        or v_new->>'data_room_id' is distinct from v_old->>'data_room_id'
      );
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
      v_moved := tg_op = 'UPDATE'
        and v_new->>'parent_folder_id' is distinct from v_old->>'parent_folder_id';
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

  -- Only a move somebody made. Deleting a folder also takes what is left in it
  -- to the top level; that is part of the deletion (a nested trigger).
  v_moved := v_moved and v_in_session and pg_trigger_depth() = 1;

  -- ------------------------------------------------------------
  -- Allowlist filtering (product-defined)
  -- ------------------------------------------------------------
  if tg_table_name = 'documents' then
    -- Upload / delete always logged, and a new title or a new place. A title
    -- that came with a new file (a restored version, a redacted Word file)
    -- belongs to that change, which has its own entry.
    if tg_op = 'UPDATE' then
      v_changes := array[]::text[];
      if v_new_title is distinct from v_old_title
        and v_new->>'storage_path' is not distinct from v_old->>'storage_path' then
        v_changes := array[null]::text[];
      end if;
      if v_moved then
        v_changes := v_changes || 'move'::text;
      end if;
      if cardinality(v_changes) = 0 then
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
    -- Folders of rooms and of the document library. The functions for keys and
    -- agents write their own entry when they create or rename a library folder.
    if v_data_room_id is null and tg_op <> 'DELETE' and not v_in_session then
      return coalesce(new, old);
    end if;
    if tg_op = 'UPDATE' then
      v_changes := array[]::text[];
      if v_new_name is distinct from v_old_name then
        v_changes := array[null]::text[];
      end if;
      if v_moved then
        v_changes := v_changes || 'move'::text;
      end if;
      if cardinality(v_changes) = 0 then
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

  -- The workspace is gone: this row goes with it, and an entry needs a
  -- workspace that exists. Deleting a workspace removes its folders, links and
  -- room access after the workspace row, so each of them lands here.
  perform 1 from public.workspaces w where w.id = v_workspace_id;
  if not found then
    return coalesce(new, old);
  end if;

  -- Critical safety: never allow FK constraints on audit_events to block mutations.
  -- Not needed on INSERT (the referenced row exists). An UPDATE can be the
  -- side effect of a deletion.
  if tg_op <> 'INSERT' then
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

  foreach v_change in array v_changes loop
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
          'change', v_change,
          'new', v_new_sanitized,
          'old', v_old_sanitized
        )
      ) || case when v_change = 'move'
        then public.audit_move_folders(tg_table_name, v_old, v_new)
        else '{}'::jsonb
      end,
      v_actor_type,
      v_actor_ref
    );
  end loop;

  return coalesce(new, old);
end;
$$;

alter function public.record_audit_event_from_trigger() owner to postgres;
revoke all on function public.record_audit_event_from_trigger() from public, anon, authenticated;
grant execute on function public.record_audit_event_from_trigger() to service_role;

-- ------------------------------------------------------------
-- 3) Viewer lists of a link, changed in the app
-- ------------------------------------------------------------

-- Every rule of a link's viewer lists as one JSON array, each with the names
-- an entry shows later. A group is named, its members never are.
create or replace function public.link_viewer_rules(p_link_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'list', r.list,
    'scope', r.scope,
    'folder_id', r.folder_id,
    'document_id', r.document_id,
    'target_name', coalesce(f.name, d.title),
    'subject', case when r.email is not null then 'email' else 'group' end,
    'email', r.email,
    'group_id', r.group_id,
    'group_name', g.name
  ))), '[]'::jsonb)
  from (
    select 'allow' as list, 'link' as scope, null::uuid as folder_id, null::uuid as document_id,
      x.email as email, null::uuid as group_id
    from public.link_allowed_emails x where x.link_id = p_link_id
    union all
    select 'allow', 'link', null, null, null, x.group_id
    from public.link_allowed_groups x where x.link_id = p_link_id
    union all
    select 'block', 'link', null, null, x.email, null
    from public.link_blocked_emails x where x.link_id = p_link_id
    union all
    select 'block', 'link', null, null, null, x.group_id
    from public.link_blocked_groups x where x.link_id = p_link_id
    union all
    select 'allow', 'room', null, null, x.email, null
    from public.link_alc_allowed_emails x where x.link_id = p_link_id
    union all
    select 'allow', 'room', null, null, null, x.group_id
    from public.link_alc_allowed_groups x where x.link_id = p_link_id
    union all
    select 'allow', 'folder', x.folder_id, null, x.email, null
    from public.link_alc_allowed_folders_emails x where x.link_id = p_link_id
    union all
    select 'allow', 'folder', x.folder_id, null, null, x.group_id
    from public.link_alc_allowed_folders_groups x where x.link_id = p_link_id
    union all
    select 'allow', 'document', null, x.document_id, x.email, null
    from public.link_alc_allowed_documents_emails x where x.link_id = p_link_id
    union all
    select 'allow', 'document', null, x.document_id, null, x.group_id
    from public.link_alc_allowed_documents_groups x where x.link_id = p_link_id
  ) r
  left join public.workspace_user_groups g on g.id = r.group_id
  left join public.folders f on f.id = r.folder_id
  left join public.documents d on d.id = r.document_id;
$$;

comment on function public.link_viewer_rules(uuid) is
  'A link''s viewer lists as one array, for the audit entry of a change. Called by the functions that change them.';

alter function public.link_viewer_rules(uuid) owner to postgres;
revoke all on function public.link_viewer_rules(uuid) from public, anon, authenticated;
grant execute on function public.link_viewer_rules(uuid) to service_role;

-- One entry for what a change added and removed, up to 50 of each with the
-- full counts. No entry when nothing changed: the app saves the lists with
-- every other setting of a link. The caller has checked the right to edit.
create or replace function public.record_link_viewers_audit(
  p_workspace_id uuid,
  p_link_id uuid,
  p_before jsonb
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_shown constant integer := 50;
  v_user_id uuid := auth.uid();
  v_after jsonb := public.link_viewer_rules(p_link_id);
  v_link public.links%rowtype;
  v_added jsonb;
  v_added_count integer;
  v_removed jsonb;
  v_removed_count integer;
begin
  if v_user_id is null then
    raise exception 'authenticated user required' using errcode = '42501';
  end if;

  select l.*
    into v_link
  from public.links l
  where l.id = p_link_id
    and l.workspace_id = p_workspace_id;
  if not found then
    return;
  end if;

  select count(*), coalesce(jsonb_agg(x.rule) filter (where x.place <= c_shown), '[]'::jsonb)
    into v_added_count, v_added
  from (
    select y.rule, row_number() over (order by y.rule) as place
    from (
      select a.value as rule from jsonb_array_elements(v_after) a
      except
      select b.value from jsonb_array_elements(p_before) b
    ) y
  ) x;

  select count(*), coalesce(jsonb_agg(x.rule) filter (where x.place <= c_shown), '[]'::jsonb)
    into v_removed_count, v_removed
  from (
    select y.rule, row_number() over (order by y.rule) as place
    from (
      select b.value as rule from jsonb_array_elements(p_before) b
      except
      select a.value from jsonb_array_elements(v_after) a
    ) y
  ) x;

  if v_added_count = 0 and v_removed_count = 0 then
    return;
  end if;

  -- audit_events_fill_actor adds the member's name.
  insert into public.audit_events (
    workspace_id,
    actor_user_id,
    event_type,
    resource_type,
    resource_id,
    data_room_id,
    document_id,
    metadata,
    actor_type
  )
  values (
    p_workspace_id,
    v_user_id,
    'link_access_changed',
    'links',
    p_link_id,
    coalesce(
      v_link.data_room_id,
      (select d.data_room_id from public.documents d where d.id = v_link.document_id)
    ),
    v_link.document_id,
    jsonb_strip_nulls(jsonb_build_object(
      'link_id', p_link_id,
      'link_name', v_link.name,
      'added_count', v_added_count,
      'added', v_added,
      'removed_count', v_removed_count,
      'removed', v_removed
    )),
    'member'
  );
end;
$$;

comment on function public.record_link_viewers_audit(uuid, uuid, jsonb) is
  'Writes one audit entry for a change of a link''s viewer lists by the signed-in member. Called by the functions that change them.';

alter function public.record_link_viewers_audit(uuid, uuid, jsonb) owner to postgres;
revoke all on function public.record_link_viewers_audit(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_link_viewers_audit(uuid, uuid, jsonb) to service_role;

-- Before: 0010_audit_event_allowlist_and_data_room_access.sql.
create or replace function public.replace_link_allowlist_rules(
  p_workspace_id uuid,
  p_link_id uuid,
  p_allowed_emails text[] default array[]::text[],
  p_blocked_emails text[] default array[]::text[],
  p_allowed_group_ids uuid[] default array[]::uuid[],
  p_blocked_group_ids uuid[] default array[]::uuid[]
)
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_actor_id uuid := auth.uid();
  v_link_document_id uuid := null;
  v_link_data_room_id uuid := null;
  v_doc_data_room_id uuid := null;
  v_can_edit boolean := false;
  v_before jsonb;
begin
  if p_workspace_id is null then
    raise exception 'workspace_id is required';
  end if;
  if p_link_id is null then
    raise exception 'link_id is required';
  end if;
  if v_actor_id is null then
    raise exception 'authenticated user required';
  end if;

  select l.document_id, l.data_room_id
    into v_link_document_id, v_link_data_room_id
  from public.links l
  where l.id = p_link_id and l.workspace_id = p_workspace_id
  for update;
  if not found then
    raise exception 'link not found';
  end if;

  if v_link_data_room_id is not null then
    v_can_edit := public.can_edit_data_room(p_workspace_id, v_link_data_room_id);
  elsif v_link_document_id is not null then
    select d.data_room_id
      into v_doc_data_room_id
    from public.documents d
    where d.id = v_link_document_id and d.workspace_id = p_workspace_id;
    if not found then
      raise exception 'document not found';
    end if;

    if v_doc_data_room_id is null then
      v_can_edit := public.can_edit_workspace_documents(p_workspace_id);
    else
      v_can_edit := public.can_edit_data_room(p_workspace_id, v_doc_data_room_id);
    end if;
  else
    raise exception 'unsupported link target';
  end if;

  if not v_can_edit then
    raise exception 'forbidden';
  end if;

  v_before := public.link_viewer_rules(p_link_id);

  delete from public.link_allowed_emails where link_id = p_link_id;
  delete from public.link_blocked_emails where link_id = p_link_id;
  delete from public.link_allowed_groups where link_id = p_link_id;
  delete from public.link_blocked_groups where link_id = p_link_id;

  with blocked as (
    select distinct lower(trim(e)) as email
    from unnest(coalesce(p_blocked_emails, array[]::text[])) e
    where char_length(trim(e)) > 0
  ),
  allowed as (
    select distinct lower(trim(e)) as email
    from unnest(coalesce(p_allowed_emails, array[]::text[])) e
    where char_length(trim(e)) > 0
      and lower(trim(e)) not in (select email from blocked)
  )
  insert into public.link_allowed_emails (workspace_id, link_id, email, created_by)
  select p_workspace_id, p_link_id, a.email, v_actor_id
  from allowed a;

  insert into public.link_blocked_emails (workspace_id, link_id, email, created_by)
  select p_workspace_id, p_link_id, b.email, v_actor_id
  from (
    select distinct lower(trim(e)) as email
    from unnest(coalesce(p_blocked_emails, array[]::text[])) e
    where char_length(trim(e)) > 0
  ) b;

  with blocked as (
    select distinct g as group_id
    from unnest(coalesce(p_blocked_group_ids, array[]::uuid[])) g
    where g is not null
  ),
  allowed as (
    select distinct g as group_id
    from unnest(coalesce(p_allowed_group_ids, array[]::uuid[])) g
    where g is not null
      and g not in (select group_id from blocked)
  )
  insert into public.link_allowed_groups (workspace_id, link_id, group_id, created_by)
  select p_workspace_id, p_link_id, a.group_id, v_actor_id
  from allowed a;

  insert into public.link_blocked_groups (workspace_id, link_id, group_id, created_by)
  select p_workspace_id, p_link_id, b.group_id, v_actor_id
  from (
    select distinct g as group_id
    from unnest(coalesce(p_blocked_group_ids, array[]::uuid[])) g
    where g is not null
  ) b;

  perform public.record_link_viewers_audit(p_workspace_id, p_link_id, v_before);
end;
$$;

alter function public.replace_link_allowlist_rules(uuid, uuid, text[], text[], uuid[], uuid[]) owner to postgres;
revoke all on function public.replace_link_allowlist_rules(uuid, uuid, text[], text[], uuid[], uuid[]) from public, anon;
grant execute on function public.replace_link_allowlist_rules(uuid, uuid, text[], text[], uuid[], uuid[]) to authenticated, service_role;

-- Before: 0010_audit_event_allowlist_and_data_room_access.sql.
create or replace function public.replace_link_alc_rules(
  p_workspace_id uuid,
  p_link_id uuid,
  p_payload jsonb
)
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_actor_id uuid := auth.uid();
  v_data_room_id uuid;
  v_missing_folders int := 0;
  v_missing_documents int := 0;
  v_overlap_emails text[] := array[]::text[];
  v_before jsonb;
begin
  if p_workspace_id is null then
    raise exception 'workspace_id is required';
  end if;
  if p_link_id is null then
    raise exception 'link_id is required';
  end if;
  if v_actor_id is null then
    raise exception 'authenticated user required';
  end if;
  if p_payload is null then
    p_payload := '{}'::jsonb;
  end if;

  select l.data_room_id
  into v_data_room_id
  from public.links l
  where l.id = p_link_id and l.workspace_id = p_workspace_id
  for update;
  if not found then
    raise exception 'link not found';
  end if;
  if v_data_room_id is null then
    raise exception 'link must be a data room link';
  end if;

  if not public.can_edit_data_room(p_workspace_id, v_data_room_id) then
    raise exception 'forbidden';
  end if;

  -- Validate referenced folders/documents are in the link's data room.
  with requested as (
    select distinct (x->>'folderId')::uuid as folder_id
    from jsonb_array_elements(coalesce(p_payload->'folders', '[]'::jsonb)) x
    where (x ? 'folderId')
  ),
  valid as (
    select r.folder_id
    from requested r
    join public.folders f on f.id = r.folder_id
    where f.workspace_id = p_workspace_id
      and f.data_room_id = v_data_room_id
  )
  select count(*) into v_missing_folders
  from requested r
  left join valid v on v.folder_id = r.folder_id
  where v.folder_id is null;

  if v_missing_folders > 0 then
    raise exception 'one or more folders not found in this data room';
  end if;

  with requested as (
    select distinct (x->>'documentId')::uuid as document_id
    from jsonb_array_elements(coalesce(p_payload->'documents', '[]'::jsonb)) x
    where (x ? 'documentId')
  ),
  valid as (
    select r.document_id
    from requested r
    join public.documents d on d.id = r.document_id
    where d.workspace_id = p_workspace_id
      and d.data_room_id = v_data_room_id
  )
  select count(*) into v_missing_documents
  from requested r
  left join valid v on v.document_id = r.document_id
  where v.document_id is null;

  if v_missing_documents > 0 then
    raise exception 'one or more documents not found in this data room';
  end if;

  -- Reject ALC rules that allow emails blocked at the link level.
  with blocked_direct as (
    select distinct lower(trim(be.email)) as email
    from public.link_blocked_emails be
    where be.workspace_id = p_workspace_id
      and be.link_id = p_link_id
      and char_length(trim(be.email)) > 0
  ),
  blocked_group_ids as (
    select distinct bg.group_id
    from public.link_blocked_groups bg
    where bg.workspace_id = p_workspace_id
      and bg.link_id = p_link_id
      and bg.group_id is not null
  ),
  blocked_group_emails as (
    select distinct lower(trim(e.email)) as email
    from public.workspace_user_group_emails e
    join blocked_group_ids g on g.group_id = e.group_id
    where e.workspace_id = p_workspace_id
      and char_length(trim(e.email)) > 0
  ),
  blocked as (
    select email from blocked_direct
    union
    select email from blocked_group_emails
  ),
  alc_direct_emails as (
    select distinct lower(trim(e)) as email
    from jsonb_array_elements_text(
      coalesce(p_payload->'room'->'allowedEmails', '[]'::jsonb)
    ) e
    where char_length(trim(e)) > 0
    union
    select distinct lower(trim(e)) as email
    from jsonb_array_elements(coalesce(p_payload->'folders', '[]'::jsonb)) x
    cross join lateral jsonb_array_elements_text(
      coalesce(x->'allowedEmails', '[]'::jsonb)
    ) e
    where (x ? 'folderId') and char_length(trim(e)) > 0
    union
    select distinct lower(trim(e)) as email
    from jsonb_array_elements(coalesce(p_payload->'documents', '[]'::jsonb)) x
    cross join lateral jsonb_array_elements_text(
      coalesce(x->'allowedEmails', '[]'::jsonb)
    ) e
    where (x ? 'documentId') and char_length(trim(e)) > 0
  ),
  alc_group_ids as (
    select distinct (trim(g))::uuid as group_id
    from jsonb_array_elements_text(
      coalesce(p_payload->'room'->'allowedGroupIds', '[]'::jsonb)
    ) g
    where char_length(trim(g)) > 0
    union
    select distinct (trim(g))::uuid as group_id
    from jsonb_array_elements(coalesce(p_payload->'folders', '[]'::jsonb)) x
    cross join lateral jsonb_array_elements_text(
      coalesce(x->'allowedGroupIds', '[]'::jsonb)
    ) g
    where (x ? 'folderId') and char_length(trim(g)) > 0
    union
    select distinct (trim(g))::uuid as group_id
    from jsonb_array_elements(coalesce(p_payload->'documents', '[]'::jsonb)) x
    cross join lateral jsonb_array_elements_text(
      coalesce(x->'allowedGroupIds', '[]'::jsonb)
    ) g
    where (x ? 'documentId') and char_length(trim(g)) > 0
  ),
  alc_group_emails as (
    select distinct lower(trim(e.email)) as email
    from public.workspace_user_group_emails e
    join alc_group_ids g on g.group_id = e.group_id
    where e.workspace_id = p_workspace_id
      and char_length(trim(e.email)) > 0
  ),
  alc_allowed as (
    select email from alc_direct_emails
    union
    select email from alc_group_emails
  ),
  overlap_emails as (
    select email from alc_allowed
    intersect
    select email from blocked
  )
  select coalesce(array_agg(email order by email), array[]::text[])
  into v_overlap_emails
  from (select email from overlap_emails order by email limit 6) s;

  if coalesce(array_length(v_overlap_emails, 1), 0) > 0 then
    raise exception 'overlapping rules: %', array_to_string(v_overlap_emails, ', ');
  end if;

  v_before := public.link_viewer_rules(p_link_id);

  -- Clear existing state.
  delete from public.link_alc_allowed_emails where link_id = p_link_id;
  delete from public.link_alc_allowed_groups where link_id = p_link_id;
  delete from public.link_alc_allowed_folders_emails where link_id = p_link_id;
  delete from public.link_alc_allowed_folders_groups where link_id = p_link_id;
  delete from public.link_alc_allowed_documents_emails where link_id = p_link_id;
  delete from public.link_alc_allowed_documents_groups where link_id = p_link_id;

  -- Room-wide allow (emails).
  with room_allowed as (
    select distinct lower(trim(e)) as email
    from jsonb_array_elements_text(
      coalesce(p_payload->'room'->'allowedEmails', '[]'::jsonb)
    ) e
    where char_length(trim(e)) > 0
  )
  insert into public.link_alc_allowed_emails (workspace_id, link_id, email, created_by)
  select p_workspace_id, p_link_id, a.email, v_actor_id
  from room_allowed a;

  -- Room-wide allow (groups).
  with room_allowed as (
    select distinct (trim(g))::uuid as group_id
    from jsonb_array_elements_text(
      coalesce(p_payload->'room'->'allowedGroupIds', '[]'::jsonb)
    ) g
    where char_length(trim(g)) > 0
  )
  insert into public.link_alc_allowed_groups (workspace_id, link_id, group_id, created_by)
  select p_workspace_id, p_link_id, a.group_id, v_actor_id
  from room_allowed a;

  -- Folder-level allow (emails).
  with folder_rules as (
    select
      (x->>'folderId')::uuid as folder_id,
      x->'allowedEmails' as allowed_emails
    from jsonb_array_elements(coalesce(p_payload->'folders', '[]'::jsonb)) x
    where (x ? 'folderId')
  ),
  normalized as (
    select distinct
      fr.folder_id,
      lower(trim(e)) as email
    from folder_rules fr
    cross join lateral jsonb_array_elements_text(coalesce(fr.allowed_emails, '[]'::jsonb)) e
    where char_length(trim(e)) > 0
  )
  insert into public.link_alc_allowed_folders_emails (workspace_id, link_id, folder_id, email, created_by)
  select p_workspace_id, p_link_id, n.folder_id, n.email, v_actor_id
  from normalized n;

  -- Folder-level allow (groups).
  with folder_rules as (
    select
      (x->>'folderId')::uuid as folder_id,
      x->'allowedGroupIds' as allowed_group_ids
    from jsonb_array_elements(coalesce(p_payload->'folders', '[]'::jsonb)) x
    where (x ? 'folderId')
  ),
  normalized as (
    select distinct
      fr.folder_id,
      (trim(g))::uuid as group_id
    from folder_rules fr
    cross join lateral jsonb_array_elements_text(coalesce(fr.allowed_group_ids, '[]'::jsonb)) g
    where char_length(trim(g)) > 0
  )
  insert into public.link_alc_allowed_folders_groups (workspace_id, link_id, folder_id, group_id, created_by)
  select p_workspace_id, p_link_id, n.folder_id, n.group_id, v_actor_id
  from normalized n;

  -- Document-level allow (emails).
  with document_rules as (
    select
      (x->>'documentId')::uuid as document_id,
      x->'allowedEmails' as allowed_emails
    from jsonb_array_elements(coalesce(p_payload->'documents', '[]'::jsonb)) x
    where (x ? 'documentId')
  ),
  normalized as (
    select distinct
      dr.document_id,
      lower(trim(e)) as email
    from document_rules dr
    cross join lateral jsonb_array_elements_text(coalesce(dr.allowed_emails, '[]'::jsonb)) e
    where char_length(trim(e)) > 0
  )
  insert into public.link_alc_allowed_documents_emails (workspace_id, link_id, document_id, email, created_by)
  select p_workspace_id, p_link_id, n.document_id, n.email, v_actor_id
  from normalized n;

  -- Document-level allow (groups).
  with document_rules as (
    select
      (x->>'documentId')::uuid as document_id,
      x->'allowedGroupIds' as allowed_group_ids
    from jsonb_array_elements(coalesce(p_payload->'documents', '[]'::jsonb)) x
    where (x ? 'documentId')
  ),
  normalized as (
    select distinct
      dr.document_id,
      (trim(g))::uuid as group_id
    from document_rules dr
    cross join lateral jsonb_array_elements_text(coalesce(dr.allowed_group_ids, '[]'::jsonb)) g
    where char_length(trim(g)) > 0
  )
  insert into public.link_alc_allowed_documents_groups (workspace_id, link_id, document_id, group_id, created_by)
  select p_workspace_id, p_link_id, n.document_id, n.group_id, v_actor_id
  from normalized n;

  perform public.record_link_viewers_audit(p_workspace_id, p_link_id, v_before);
end;
$$;

alter function public.replace_link_alc_rules(uuid, uuid, jsonb) owner to postgres;
revoke all on function public.replace_link_alc_rules(uuid, uuid, jsonb) from public, anon;
grant execute on function public.replace_link_alc_rules(uuid, uuid, jsonb) to authenticated, service_role;

-- ------------------------------------------------------------
-- 4) Names and listing of entries
-- ------------------------------------------------------------

-- An add-on's entry carries "addon" in its metadata, which only the server
-- writes. The four events of record_internal_audit_event are left out: a
-- signed-in member chooses the metadata there.
create or replace function public.audit_event_is_addon(
  p_event_type text,
  p_metadata jsonb
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    jsonb_typeof(p_metadata) = 'object'
    and p_metadata ? 'addon'
    and lower(btrim(coalesce(p_event_type, ''))) not in (
      'insert', 'update', 'delete',
      'document_viewed', 'document_downloaded', 'data_room_opened', 'data_room_zip_downloaded'
    ),
    false
  );
$$;

comment on function public.audit_event_is_addon(text, jsonb) is
  'Whether an audit entry is the add-on''s own. Its action and kind then start with "addon.".';

alter function public.audit_event_is_addon(text, jsonb) owner to postgres;
revoke all on function public.audit_event_is_addon(text, jsonb) from public, anon;
grant execute on function public.audit_event_is_addon(text, jsonb) to authenticated, service_role;

-- Before: 20261223100000_audit_file_and_room_changes.sql.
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
  -- An add-on's entry keeps its own names, apart from Core's.
  if public.audit_event_is_addon(p_event_type, p_metadata) then
    return 'addon.' || v_event;
  end if;

  v_resource := case v_resource
    when 'document' then 'documents'
    when 'data_room' then 'data_rooms'
    when 'link' then 'links'
    else v_resource
  end;

  if v_resource = 'documents' then
    if v_event = 'insert' then return 'document.uploaded'; end if;
    if v_event = 'update'
      and jsonb_typeof(p_metadata) = 'object'
      and p_metadata->>'change' in ('replaced', 'redacted', 'restored') then
      return 'document.' || (p_metadata->>'change');
    end if;
    if v_event = 'update'
      and jsonb_typeof(p_metadata) = 'object'
      and p_metadata->>'change' = 'move' then
      return 'document.moved';
    end if;
    if v_event = 'update' then return 'document.renamed'; end if;
    if v_event = 'delete' then return 'document.deleted'; end if;
  elsif v_resource = 'data_rooms' then
    if v_event = 'insert' then return 'data_room.created'; end if;
  elsif v_resource = 'data_room_documents' then
    if v_event = 'insert' then return 'document.uploaded'; end if;
    if v_event = 'delete' then return 'document.deleted'; end if;
  elsif v_resource = 'folders' then
    if v_event = 'insert' then return 'folder.created'; end if;
    if v_event = 'update'
      and jsonb_typeof(p_metadata) = 'object'
      and p_metadata->>'change' = 'move' then
      return 'folder.moved';
    end if;
    if v_event = 'update' then return 'folder.renamed'; end if;
    if v_event = 'delete' then return 'folder.deleted'; end if;
  elsif v_resource = 'links' then
    if v_event = 'insert' then return 'link.created'; end if;
    if v_event = 'update' then return 'link.updated'; end if;
    if v_event = 'delete' then return 'link.deleted'; end if;
    if v_event in ('link_access_changed', 'link_access_granted', 'link_access_revoked') then
      return 'link.viewers_changed';
    end if;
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

-- Before: 20261218100100_audit_actor.sql.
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
  -- An add-on's entry names its own kind of thing, saved with the entry.
  if public.audit_event_is_addon(p_event_type, p_metadata) then
    resource_kind := 'addon.' || lower(trim(both from coalesce(p_resource_type, '')));
    resource_name := coalesce(
      case when jsonb_typeof(v_meta->'resource_name') = 'string'
        then trim(both from v_meta->>'resource_name') end,
      ''
    );
    resource_id := p_resource_id;
    return next;
    return;
  end if;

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
    -- A change of the viewer list saves the link's name beside it.
    if v_entry_name is null and jsonb_typeof(v_meta->'link_name') = 'string' then
      v_entry_name := nullif(trim(both from v_meta->>'link_name'), '');
    end if;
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

-- Before: 20261223100000_audit_file_and_room_changes.sql. A library folder has
-- no document and no room, so only the log of the whole workspace shows it.
create or replace function public.audit_event_is_listed(
  p_event_type text,
  p_resource_type text,
  p_data_room_id uuid,
  p_metadata jsonb
)
returns boolean
language sql
immutable
set search_path = public
as $$
  with entry as (
    select
      lower(coalesce(p_event_type, '')) as ev,
      lower(coalesce(p_resource_type, '')) as res,
      -- The screen read old/new only from trigger entries (metadata with
      -- "table" or "operation").
      case
        when jsonb_typeof(p_metadata) = 'object'
          and (p_metadata ? 'table' or p_metadata ? 'operation')
          then p_metadata
      end as meta
  )
  select case
    when public.audit_event_is_addon(p_event_type, p_metadata) then true
    when i.ev like 'comment\_%' then true
    when i.res = 'documents' then
      case
        when i.ev in ('insert', 'delete') then true
        -- A new file (replaced, redacted or restored) or a new place.
        when i.ev = 'update'
          and i.meta->>'change' in ('replaced', 'redacted', 'restored', 'move') then true
        when i.ev = 'update' then
          coalesce(
            jsonb_typeof(i.meta->'old'->'title') = 'string'
            and jsonb_typeof(i.meta->'new'->'title') = 'string'
            and trim(both from i.meta->'old'->>'title')
              <> trim(both from i.meta->'new'->>'title'),
            false
          )
        else false
      end
    when i.res = 'data_rooms' then
      case
        when i.ev = 'insert' then true
        -- A new name or description. An empty description is left out of the
        -- saved row, so a missing key counts as empty.
        when i.ev = 'update' then
          coalesce(
            jsonb_typeof(i.meta->'old') = 'object'
            and jsonb_typeof(i.meta->'new') = 'object'
            and (
              i.meta->'old'->>'name' is distinct from i.meta->'new'->>'name'
              or i.meta->'old'->>'description'
                is distinct from i.meta->'new'->>'description'
            ),
            false
          )
        else false
      end
    when i.res = 'links' then
      case
        when i.ev in ('insert', 'delete') then true
        -- The viewer list.
        when i.ev in ('link_access_changed', 'link_access_granted', 'link_access_revoked') then true
        -- Opening an open-once link uses it up: revoked_at is filled and
        -- nothing else. Nobody changed the link.
        when i.ev = 'update' then
          not coalesce(
            i.meta->'new'->>'open_once' = 'true'
            and i.meta->'old'->>'revoked_at' is null
            and i.meta->'new'->>'revoked_at' is not null
            and (i.meta->'new') - 'revoked_at' = (i.meta->'old') - 'revoked_at',
            false
          )
        else false
      end
    when i.res = 'data_room_documents' then i.ev in ('insert', 'delete')
    when i.res = 'folders' then
      case
        when i.ev in ('insert', 'delete') then true
        when i.ev = 'update' and i.meta->>'change' = 'move' then true
        when i.ev = 'update' then
          coalesce(
            jsonb_typeof(i.meta->'old'->'name') = 'string'
            and jsonb_typeof(i.meta->'new'->'name') = 'string'
            and trim(both from i.meta->'old'->>'name')
              <> trim(both from i.meta->'new'->>'name'),
            false
          )
        else false
      end
    when i.res = 'data_room_members' then i.ev in ('insert', 'delete')
    else false
  end
  from entry i;
$$;

-- ------------------------------------------------------------
-- 5) The log of the whole workspace
--
-- Separate functions, so that list_audit_events still refuses a call that lost
-- its document or room. Both run with the caller's rights: the owner-only row
-- policy (audit_events_select_owners) gives anybody else no rows.
-- ------------------------------------------------------------

-- list_audit_events (20261218100200_audit_log_paging.sql) without a document
-- or room. Same filters, order and paging.
create or replace function public.list_workspace_audit_events(
  p_workspace_id uuid,
  p_from timestamptz default null,
  p_to timestamptz default null,
  p_actions text[] default null,
  p_actor_type text default null,
  p_actor_user_id uuid default null,
  p_actor_ref text default null,
  p_actor_email text default null,
  p_cursor_created_at timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 50
)
returns table (
  id uuid,
  created_at timestamptz,
  event_type text,
  resource_type text,
  action text,
  resource_kind text,
  resource_name text,
  resource_id uuid,
  actor_type text,
  actor_ref text,
  actor_user_id uuid,
  actor_name text,
  actor_email text,
  document_id uuid,
  document_name text,
  data_room_id uuid,
  data_room_name text,
  metadata jsonb
)
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_actions text[] := null;
  v_actor_type text := nullif(trim(both from coalesce(p_actor_type, '')), '');
  v_actor_ref text := nullif(trim(both from coalesce(p_actor_ref, '')), '');
  v_actor_email text := nullif(lower(trim(both from coalesce(p_actor_email, ''))), '');
begin
  if p_workspace_id is null then
    raise exception 'workspace_id is required' using errcode = '22023';
  end if;

  if (p_cursor_created_at is null) <> (p_cursor_id is null) then
    raise exception 'the page cursor needs both created_at and id' using errcode = '22023';
  end if;

  if p_from is not null and p_to is not null and p_from >= p_to then
    raise exception 'the time range must end after it starts' using errcode = '22023';
  end if;

  if v_actor_type is null then
    if p_actor_user_id is not null or v_actor_ref is not null or v_actor_email is not null then
      raise exception 'an actor filter needs the actor type' using errcode = '22023';
    end if;
  elsif v_actor_type not in ('member', 'viewer', 'key', 'agent', 'system', 'unknown') then
    raise exception 'unsupported actor type' using errcode = '22023';
  end if;

  if p_actions is not null then
    select array_agg(distinct lower(trim(both from a.k)))
      into v_actions
    from unnest(p_actions) as a(k)
    where nullif(trim(both from coalesce(a.k, '')), '') is not null;
  end if;

  return query
  with page as (
    select
      e.id,
      e.created_at,
      e.workspace_id,
      e.event_type,
      e.resource_type,
      e.resource_id,
      e.document_id,
      e.data_room_id,
      e.metadata,
      e.actor_type,
      e.actor_ref,
      e.actor_user_id,
      e.actor_name,
      e.actor_email,
      a.action_key
    from public.audit_events e
    cross join lateral (
      select public.audit_event_action(e.event_type, e.resource_type, e.metadata) as action_key
    ) a
    where e.workspace_id = p_workspace_id
      and (p_from is null or e.created_at >= p_from)
      and (p_to is null or e.created_at < p_to)
      -- The plain bound lets the index skip newer rows; the row comparison
      -- decides ties on created_at by id.
      and (p_cursor_created_at is null or e.created_at <= p_cursor_created_at)
      and (
        p_cursor_created_at is null
        or (e.created_at, e.id) < (p_cursor_created_at, p_cursor_id)
      )
      and public.audit_event_is_listed(e.event_type, e.resource_type, e.data_room_id, e.metadata)
      and (v_actions is null or a.action_key = any (v_actions))
      and (
        v_actor_type is null
        or (
          e.actor_type = v_actor_type
          and e.actor_user_id is not distinct from p_actor_user_id
          and e.actor_ref is not distinct from v_actor_ref
          and (
            v_actor_type <> 'viewer'
            or nullif(lower(trim(both from coalesce(e.actor_email, ''))), '') is not distinct from v_actor_email
          )
        )
      )
    order by e.created_at desc, e.id desc
    limit v_limit
  )
  select
    pg.id,
    pg.created_at,
    pg.event_type,
    pg.resource_type,
    pg.action_key,
    r.resource_kind,
    r.resource_name,
    r.resource_id,
    pg.actor_type,
    pg.actor_ref,
    pg.actor_user_id,
    pg.actor_name,
    pg.actor_email,
    pg.document_id,
    -- The name saved with the entry when the entry is about this document,
    -- else its current title, else '' (deleted or out of reach).
    coalesce(
      case
        when r.resource_kind = 'document'
          and r.resource_id = pg.document_id
          and r.resource_name <> ''
          then r.resource_name
      end,
      nullif(trim(both from d.title), ''),
      ''
    ),
    pg.data_room_id,
    coalesce(
      case
        when r.resource_kind = 'data_room'
          and r.resource_id = pg.data_room_id
          and r.resource_name <> ''
          then r.resource_name
      end,
      nullif(trim(both from dr.name), ''),
      ''
    ),
    pg.metadata
  from page pg
  cross join lateral public.audit_event_resource(
    pg.workspace_id,
    pg.event_type,
    pg.resource_type,
    pg.resource_id,
    pg.document_id,
    pg.data_room_id,
    pg.metadata
  ) r
  left join public.documents d
    on d.id = pg.document_id
   and d.workspace_id = pg.workspace_id
  left join public.data_rooms dr
    on dr.id = pg.data_room_id
   and dr.workspace_id = pg.workspace_id
  order by pg.created_at desc, pg.id desc;
end;
$$;

comment on function public.list_workspace_audit_events(uuid, timestamptz, timestamptz, text[], text, uuid, text, text, timestamptz, uuid, integer) is
  'One keyset page (created_at desc, id desc) of the owner audit log of a whole workspace, with time, action and actor filters. Caller''s rights: the owner-only row policy applies.';

revoke all on function public.list_workspace_audit_events(uuid, timestamptz, timestamptz, text[], text, uuid, text, text, timestamptz, uuid, integer) from public, anon;
grant execute on function public.list_workspace_audit_events(uuid, timestamptz, timestamptz, text[], text, uuid, text, text, timestamptz, uuid, integer) to authenticated, service_role;

-- list_audit_actors for the newest 20,000 entries of a workspace, so that the
-- filter of a long log still opens quickly.
create or replace function public.list_workspace_audit_actors(
  p_workspace_id uuid
)
returns table (
  actor_type text,
  actor_user_id uuid,
  actor_ref text,
  actor_email text,
  actor_name text,
  event_count bigint,
  last_event_at timestamptz
)
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if p_workspace_id is null then
    raise exception 'workspace_id is required' using errcode = '22023';
  end if;

  return query
  with listed as (
    select
      e.id,
      e.created_at,
      e.actor_type as a_type,
      e.actor_user_id as a_user_id,
      e.actor_ref as a_ref,
      case
        when e.actor_type = 'viewer'
          then nullif(lower(trim(both from coalesce(e.actor_email, ''))), '')
      end as a_email_key,
      nullif(trim(both from coalesce(e.actor_name, '')), '') as a_name,
      nullif(trim(both from coalesce(e.actor_email, '')), '') as a_email
    from public.audit_events e
    where e.workspace_id = p_workspace_id
      and public.audit_event_is_listed(e.event_type, e.resource_type, e.data_room_id, e.metadata)
    order by e.created_at desc, e.id desc
    limit 20000
  )
  select
    l.a_type,
    l.a_user_id,
    l.a_ref,
    coalesce(
      l.a_email_key,
      (array_agg(l.a_email order by l.created_at desc, l.id desc)
        filter (where l.a_email is not null))[1]
    ),
    (array_agg(l.a_name order by l.created_at desc, l.id desc)
      filter (where l.a_name is not null))[1],
    count(*),
    max(l.created_at)
  from listed l
  group by l.a_type, l.a_user_id, l.a_ref, l.a_email_key
  order by max(l.created_at) desc, l.a_type, l.a_ref nulls first
  limit 500;
end;
$$;

comment on function public.list_workspace_audit_actors(uuid) is
  'Distinct actors of the newest 20,000 owner audit log entries of a workspace, for the actor filter. Caller''s rights: the owner-only row policy applies.';

revoke all on function public.list_workspace_audit_actors(uuid) from public, anon;
grant execute on function public.list_workspace_audit_actors(uuid) to authenticated, service_role;

-- ------------------------------------------------------------
-- 6) An accepted invitation
--
-- The person is no member yet, so row-level security lets them write neither
-- their membership nor their rooms. The app calls this for the signed-in user
-- with the service role. It checks itself that the invitation is addressed to
-- that user's email and still open, and does everything or nothing.
-- ------------------------------------------------------------

create or replace function public.accept_workspace_invite(
  p_invite_id uuid,
  p_user_id uuid
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_email text;
  v_invite public.workspace_invites%rowtype;
  v_accepted_at timestamptz := now();
  v_previous_actor text;
begin
  select lower(btrim(coalesce(u.email, '')))
    into v_email
  from auth.users u
  where u.id = p_user_id;
  if not found or v_email = '' then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  end if;

  select i.*
    into v_invite
  from public.workspace_invites i
  where i.id = p_invite_id
  for update;
  if not found or lower(btrim(coalesce(v_invite.email, ''))) <> v_email then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  end if;

  if v_invite.revoked_at is not null
    or v_invite.accepted_at is not null
    or v_invite.expires_at < now() then
    return jsonb_build_object('ok', false, 'code', 'NOT_OPEN');
  end if;

  v_previous_actor := current_setting('dockosha.audit_actor', true);
  perform public.set_audit_actor(
    jsonb_build_object('type', 'member', 'userId', p_user_id)
  );

  insert into public.workspace_members (
    workspace_id, user_id, documents_access, data_rooms_access_all
  )
  values (
    v_invite.workspace_id, p_user_id, v_invite.documents_access, v_invite.data_rooms_access_all
  )
  on conflict do nothing;
  if not found then
    perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);
    return jsonb_build_object('ok', false, 'code', 'ALREADY_MEMBER');
  end if;

  if v_invite.data_rooms_access_all = 'none'::public.access_level then
    insert into public.data_room_members (
      workspace_id, data_room_id, user_id, access_level, created_by
    )
    select a.workspace_id, a.data_room_id, p_user_id, a.access_level, v_invite.invited_by
    from public.workspace_invite_data_room_access a
    where a.invite_id = v_invite.id
      and a.workspace_id = v_invite.workspace_id
    on conflict (data_room_id, user_id) do update
      set access_level = excluded.access_level;
  end if;

  update public.workspace_invites i
  set accepted_at = v_accepted_at,
      accepted_by = p_user_id,
      rejected_at = null,
      rejected_by = null
  where i.id = v_invite.id;

  perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);

  return jsonb_build_object(
    'ok', true,
    'workspace_id', v_invite.workspace_id,
    'accepted_at', v_accepted_at
  );
end;
$$;

comment on function public.accept_workspace_invite(uuid, uuid) is
  'Accepts an open invitation for the user it is addressed to: membership, rooms and the invitation in one step. Service role only.';

alter function public.accept_workspace_invite(uuid, uuid) owner to postgres;
revoke all on function public.accept_workspace_invite(uuid, uuid) from public, anon, authenticated;
grant execute on function public.accept_workspace_invite(uuid, uuid) to service_role;

-- ------------------------------------------------------------
-- 7) Deleting a room in a member's name
-- ------------------------------------------------------------

create or replace function public.delete_data_room_for_member(
  p_workspace_id uuid,
  p_data_room_id uuid,
  p_user_id uuid
)
returns table (
  logical_bucket text,
  storage_path text
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_previous_actor text := current_setting('dockosha.audit_actor', true);
begin
  if not coalesce(
    public.organize_user_can_edit_scope(p_user_id, p_workspace_id, p_data_room_id)
      and p_data_room_id is not null,
    false
  ) then
    raise exception 'data room not found' using errcode = 'P0002';
  end if;

  perform public.set_audit_actor(
    jsonb_build_object('type', 'member', 'userId', p_user_id)
  );

  return query
  select c.logical_bucket, c.storage_path
  from public.delete_data_room_cascade(p_workspace_id, p_data_room_id) c;

  perform set_config('dockosha.audit_actor', coalesce(v_previous_actor, ''), true);
end;
$$;

comment on function public.delete_data_room_for_member(uuid, uuid, uuid) is
  'delete_data_room_cascade for a member who may edit the room, who is then named in the audit entries. Service role only.';

alter function public.delete_data_room_for_member(uuid, uuid, uuid) owner to postgres;
revoke all on function public.delete_data_room_for_member(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.delete_data_room_for_member(uuid, uuid, uuid) to service_role;
