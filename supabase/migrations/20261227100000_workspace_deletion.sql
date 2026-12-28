-- Deleting a workspace or an account finishes at the first try, and the stored
-- files go last.
--
-- 1) record_audit_event_from_trigger writes nothing once the workspace is
--    gone. Until now it tried to write one entry for each folder, link and
--    room access that went with the workspace, and the database refused the
--    whole deletion.
-- 2) delete_workspace_cascade also removes the workspace's deletion claims (an
--    unfinished file deletion refused the rest with P0006) and stores one
--    clean-up job in the same transaction. The job belongs to no workspace, so
--    it survives. It removes the stored files and tells the add-on; the app
--    runs it right after this, and repeats it until it succeeds.
-- 3) delete_workspace_with_cleanup: the same for a named owner, answering the
--    clean-up job's id.
-- 4) claim_workspace_cleanup_job: the next clean-up that is due. It works
--    without the job runner, so BACKGROUND_JOBS=off does not stop it.
--
-- Checked against every foreign key of the workspace's tables: none of them
-- restricts, except the ones to auth.users, which deleting a workspace does
-- not touch. One "set null" is refused by a trigger (a link's NDA template,
-- trg_prevent_nda_template_change), so links are removed before the templates.
--
-- Additive only: new bodies for two functions, two new functions, one index.

-- ------------------------------------------------------------
-- 1) The audit trigger. The body is the one of 20261218100100_audit_actor.sql
--    plus the check of the workspace.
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

  -- The workspace is gone: this row goes with it, and an entry needs a
  -- workspace that exists. Deleting a workspace removes its folders, links and
  -- room access after the workspace row, so each of them lands here.
  perform 1 from public.workspaces w where w.id = v_workspace_id;
  if not found then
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

alter function public.record_audit_event_from_trigger() owner to postgres;
revoke all on function public.record_audit_event_from_trigger() from public, anon, authenticated;
grant execute on function public.record_audit_event_from_trigger() to service_role;

-- ------------------------------------------------------------
-- 2) Everything of a workspace, and its clean-up job
-- ------------------------------------------------------------

create index if not exists background_jobs_workspace_cleanup_idx
  on public.background_jobs (run_after)
  where type = 'workspace.cleanup';

create or replace function public.delete_workspace_cascade(
  p_workspace_id uuid
) returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  -- The lock keeps new files, rooms and links out until the end, and makes a
  -- second request wait and then find nothing.
  perform 1
  from public.workspaces w
  where w.id = p_workspace_id
  for update;
  if not found then
    return;
  end if;

  -- An unfinished file deletion guards its files against every change.
  delete from public.document_deletion_claims c
  where c.workspace_id = p_workspace_id;

  delete from public.documents d
  where d.workspace_id = p_workspace_id;

  -- Before the NDA templates: a link refuses to lose its template.
  delete from public.links l
  where l.workspace_id = p_workspace_id;

  perform public.enqueue_background_job(
    p_type => 'workspace.cleanup',
    p_workspace_id => null,
    p_payload => jsonb_build_object('workspaceId', p_workspace_id),
    p_actor => jsonb_build_object('type', 'unknown'),
    p_idempotency_key => p_workspace_id::text,
    p_max_attempts => 50
  );

  delete from public.workspaces w
  where w.id = p_workspace_id;
end;
$$;

comment on function public.delete_workspace_cascade(uuid) is
  'Deletes a workspace with all its rows and stores the clean-up job for its files, in one transaction. Service role only; the caller checks the owner (delete_workspace_with_cleanup does it itself).';

alter function public.delete_workspace_cascade(uuid) owner to postgres;
revoke all on function public.delete_workspace_cascade(uuid) from public, anon, authenticated;
grant execute on function public.delete_workspace_cascade(uuid) to service_role;

-- ------------------------------------------------------------
-- 3) The same for the owner who asked
--
-- Returns the clean-up job's id. Null when the workspace is already gone and
-- its clean-up has finished. Refuses anybody but the workspace's owner.
-- ------------------------------------------------------------

create or replace function public.delete_workspace_with_cleanup(
  p_workspace_id uuid,
  p_user_id uuid
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_owner_id uuid;
  v_job_id uuid;
begin
  if p_workspace_id is null or p_user_id is null then
    raise exception 'workspace and owner are required' using errcode = '22023';
  end if;

  select w.created_by
    into v_owner_id
  from public.workspaces w
  where w.id = p_workspace_id
  for update;

  if found then
    if v_owner_id is distinct from p_user_id then
      raise exception 'only the owner may delete a workspace' using errcode = '42501';
    end if;

    perform public.delete_workspace_cascade(p_workspace_id);

    update public.background_jobs j
    set actor = jsonb_build_object('type', 'member', 'userId', p_user_id)
    where j.type = 'workspace.cleanup'
      and j.idempotency_key = p_workspace_id::text;
  end if;

  select j.id
    into v_job_id
  from public.background_jobs j
  where j.type = 'workspace.cleanup'
    and j.idempotency_key = p_workspace_id::text;

  return v_job_id;
end;
$$;

comment on function public.delete_workspace_with_cleanup(uuid, uuid) is
  'Deletes a workspace for its owner and returns the id of the clean-up job for its files. Service role only.';

alter function public.delete_workspace_with_cleanup(uuid, uuid) owner to postgres;
revoke all on function public.delete_workspace_with_cleanup(uuid, uuid) from public, anon, authenticated;
grant execute on function public.delete_workspace_with_cleanup(uuid, uuid) to service_role;

-- ------------------------------------------------------------
-- 4) The next clean-up that is due
--
-- As claim_background_job, for clean-ups only (or one of them, p_job_id), with
-- two differences: a clean-up that used up its attempts starts again an hour
-- later, because nothing else would remove those files; and finished ones are
-- removed, so that no row names a workspace that no longer exists.
-- ------------------------------------------------------------

create or replace function public.claim_workspace_cleanup_job(
  p_lease_ms integer,
  p_job_id uuid default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := public.background_jobs_now();
  v_lease interval := make_interval(
    secs => greatest(coalesce(p_lease_ms, 60000), 1000) / 1000.0
  );
  v_job public.background_jobs%rowtype;
begin
  delete from public.background_jobs j
  where j.type = 'workspace.cleanup'
    and j.status = 'succeeded';

  select *
  into v_job
  from public.background_jobs j
  where j.type = 'workspace.cleanup'
    and (p_job_id is null or j.id = p_job_id)
    and (
      (j.status in ('queued', 'failed') and j.run_after <= v_now)
      or (j.status = 'running' and j.lease_until <= v_now)
      or (j.status = 'dead' and j.finished_at <= v_now - interval '1 hour')
    )
  order by j.run_after, j.created_at, j.id
  limit 1
  for update skip locked;

  if not found then
    return null;
  end if;

  update public.background_jobs j
  set status = 'running',
      attempts = case when v_job.status = 'dead' then 1 else j.attempts + 1 end,
      lease_token = gen_random_uuid(),
      lease_until = v_now + v_lease,
      last_run_at = v_now,
      finished_at = null,
      updated_at = v_now
  where j.id = v_job.id
  returning * into v_job;

  return to_jsonb(v_job);
end;
$$;

comment on function public.claim_workspace_cleanup_job(integer, uuid) is
  'Claims one due clean-up of a deleted workspace under a lease, also while background jobs are off. Service role only.';

alter function public.claim_workspace_cleanup_job(integer, uuid) owner to postgres;
revoke all on function public.claim_workspace_cleanup_job(integer, uuid) from public, anon, authenticated;
grant execute on function public.claim_workspace_cleanup_job(integer, uuid) to service_role;
