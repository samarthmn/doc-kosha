-- Pre-AI, item 1: rights checks for an explicit caller.
--
-- Additive only: six new functions. Nothing existing is changed; the
-- auth.uid() helpers below keep serving row-level security and the app.
--
-- Why: an API key or a delegated grant has no session, so auth.uid() is null
-- and the existing helpers cannot judge the member it acts for. Called through
-- the service role they are no help either: has_workspace_role() and
-- is_workspace_member() answer true for the service role in every workspace.
-- Core services that take an explicit caller (src/server/serviceCaller.ts)
-- therefore check the caller's user with these helpers, which take the user
-- id and repeat the existing rules for that user:
--
--   user_can_access_workspace_documents(p_user_id, p_workspace_id)
--     = can_access_workspace_documents(ws)   (0006_data_room_alc_and_membership_access.sql)
--   user_can_edit_workspace_documents(p_user_id, p_workspace_id)
--     = can_edit_workspace_documents(ws)     (0006)
--   user_can_access_data_room(p_user_id, p_room_id)
--     = can_access_data_room(ws, room_id)    (0006), ws being the room's own workspace
--   user_can_edit_data_room(p_user_id, p_room_id)
--     = can_edit_data_room(ws, room_id)      (0006), ws being the room's own workspace
--   user_can_create_data_room(p_user_id, p_workspace_id)
--     = can_create_data_room(ws)             (0038_data_room_delete_and_create_permissions.sql)
--   user_is_workspace_owner(p_user_id, p_workspace_id)
--     = has_workspace_role(ws, array['owner']) for a signed-in user (0009_fix_workspace_role_helpers_rls_recursion.sql)
--
-- The rules, for the named user instead of auth.uid():
-- - owner: workspaces.created_by is the user (has_workspace_role);
-- - member: a workspace_members row (is_workspace_member; the owner counts
--   as a member through created_by);
-- - workspace documents: workspace_has_entitlement(ws), and the owner or a
--   member whose documents_access is viewer or editor (read) / editor (edit);
-- - a room: workspace_has_entitlement(ws), and the owner, or a member whose
--   data_rooms_access_all is viewer or editor (read) / editor (edit), or a
--   member with a data_room_members row for the room at viewer or editor
--   (read) / editor (edit);
-- - creating rooms: workspace_has_entitlement(ws), and the owner or a member
--   whose data_rooms_access_all is editor;
-- - ownership needs no entitlement, as has_workspace_role needs none.
--
-- The room helpers take the room id only and look up its workspace, so a
-- room that does not exist answers false. Services still check that the room
-- belongs to the caller's workspace (callerHasPermission does).
--
-- workspace_has_entitlement (0001_init.sql) still counts an unexpired trial,
-- as the auth.uid() helpers do. Paid-only API access is item 5's
-- workspace_has_feature rule, not these helpers.
--
-- security definer (owner postgres) so the reads are not filtered by
-- row-level security; search_path is empty and every name is qualified.
-- Execute is granted to the service role only: a signed-in user cannot ask
-- about anyone else's rights.

-- ------------------------------------------------------------
-- 1) Documents outside rooms
-- ------------------------------------------------------------

create or replace function public.user_can_access_workspace_documents(
  p_user_id uuid,
  p_workspace_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    p_user_id is not null
    and p_workspace_id is not null
    and public.workspace_has_entitlement(p_workspace_id)
    and (
      exists (
        select 1
        from public.workspaces w
        where w.id = p_workspace_id
          and w.created_by = p_user_id
      )
      or exists (
        select 1
        from public.workspace_members wm
        where wm.workspace_id = p_workspace_id
          and wm.user_id = p_user_id
          and wm.documents_access in ('viewer'::public.access_level, 'editor'::public.access_level)
      )
    );
$$;

comment on function public.user_can_access_workspace_documents(uuid, uuid) is
  'can_access_workspace_documents(ws) for the named user instead of auth.uid(). Service role only.';

create or replace function public.user_can_edit_workspace_documents(
  p_user_id uuid,
  p_workspace_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    p_user_id is not null
    and p_workspace_id is not null
    and public.workspace_has_entitlement(p_workspace_id)
    and (
      exists (
        select 1
        from public.workspaces w
        where w.id = p_workspace_id
          and w.created_by = p_user_id
      )
      or exists (
        select 1
        from public.workspace_members wm
        where wm.workspace_id = p_workspace_id
          and wm.user_id = p_user_id
          and wm.documents_access = 'editor'::public.access_level
      )
    );
$$;

comment on function public.user_can_edit_workspace_documents(uuid, uuid) is
  'can_edit_workspace_documents(ws) for the named user instead of auth.uid(). Service role only.';

-- ------------------------------------------------------------
-- 2) Data rooms
-- ------------------------------------------------------------

create or replace function public.user_can_access_data_room(
  p_user_id uuid,
  p_room_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (
      select
        public.workspace_has_entitlement(dr.workspace_id)
        and (
          exists (
            select 1
            from public.workspaces w
            where w.id = dr.workspace_id
              and w.created_by = p_user_id
          )
          or exists (
            select 1
            from public.workspace_members wm
            where wm.workspace_id = dr.workspace_id
              and wm.user_id = p_user_id
              and wm.data_rooms_access_all in ('viewer'::public.access_level, 'editor'::public.access_level)
          )
          or (
            exists (
              select 1
              from public.workspace_members wm
              where wm.workspace_id = dr.workspace_id
                and wm.user_id = p_user_id
            )
            and exists (
              select 1
              from public.data_room_members drm
              where drm.workspace_id = dr.workspace_id
                and drm.data_room_id = dr.id
                and drm.user_id = p_user_id
                and drm.access_level in ('viewer'::public.access_level, 'editor'::public.access_level)
            )
          )
        )
      from public.data_rooms dr
      where dr.id = p_room_id
        and p_user_id is not null
    ),
    false
  );
$$;

comment on function public.user_can_access_data_room(uuid, uuid) is
  'can_access_data_room(ws, room_id) for the named user instead of auth.uid(), ws being the room''s workspace. False for a missing room. Service role only.';

create or replace function public.user_can_edit_data_room(
  p_user_id uuid,
  p_room_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (
      select
        public.workspace_has_entitlement(dr.workspace_id)
        and (
          exists (
            select 1
            from public.workspaces w
            where w.id = dr.workspace_id
              and w.created_by = p_user_id
          )
          or exists (
            select 1
            from public.workspace_members wm
            where wm.workspace_id = dr.workspace_id
              and wm.user_id = p_user_id
              and wm.data_rooms_access_all = 'editor'::public.access_level
          )
          or (
            exists (
              select 1
              from public.workspace_members wm
              where wm.workspace_id = dr.workspace_id
                and wm.user_id = p_user_id
            )
            and exists (
              select 1
              from public.data_room_members drm
              where drm.workspace_id = dr.workspace_id
                and drm.data_room_id = dr.id
                and drm.user_id = p_user_id
                and drm.access_level = 'editor'::public.access_level
            )
          )
        )
      from public.data_rooms dr
      where dr.id = p_room_id
        and p_user_id is not null
    ),
    false
  );
$$;

comment on function public.user_can_edit_data_room(uuid, uuid) is
  'can_edit_data_room(ws, room_id) for the named user instead of auth.uid(), ws being the room''s workspace. False for a missing room. Service role only.';

create or replace function public.user_can_create_data_room(
  p_user_id uuid,
  p_workspace_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    p_user_id is not null
    and p_workspace_id is not null
    and public.workspace_has_entitlement(p_workspace_id)
    and (
      exists (
        select 1
        from public.workspaces w
        where w.id = p_workspace_id
          and w.created_by = p_user_id
      )
      or exists (
        select 1
        from public.workspace_members wm
        where wm.workspace_id = p_workspace_id
          and wm.user_id = p_user_id
          and wm.data_rooms_access_all = 'editor'::public.access_level
      )
    );
$$;

comment on function public.user_can_create_data_room(uuid, uuid) is
  'can_create_data_room(ws) for the named user instead of auth.uid(). Service role only.';

-- ------------------------------------------------------------
-- 3) Ownership
-- ------------------------------------------------------------

create or replace function public.user_is_workspace_owner(
  p_user_id uuid,
  p_workspace_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    p_user_id is not null
    and p_workspace_id is not null
    and exists (
      select 1
      from public.workspaces w
      where w.id = p_workspace_id
        and w.created_by = p_user_id
    );
$$;

comment on function public.user_is_workspace_owner(uuid, uuid) is
  'has_workspace_role(ws, array[''owner'']) for the named user instead of auth.uid(). No entitlement needed. Service role only.';

-- ------------------------------------------------------------
-- 4) Owner and grants: service role only
-- ------------------------------------------------------------

alter function public.user_can_access_workspace_documents(uuid, uuid) owner to postgres;
alter function public.user_can_edit_workspace_documents(uuid, uuid) owner to postgres;
alter function public.user_can_access_data_room(uuid, uuid) owner to postgres;
alter function public.user_can_edit_data_room(uuid, uuid) owner to postgres;
alter function public.user_can_create_data_room(uuid, uuid) owner to postgres;
alter function public.user_is_workspace_owner(uuid, uuid) owner to postgres;

revoke all on function public.user_can_access_workspace_documents(uuid, uuid) from public, anon, authenticated;
revoke all on function public.user_can_edit_workspace_documents(uuid, uuid) from public, anon, authenticated;
revoke all on function public.user_can_access_data_room(uuid, uuid) from public, anon, authenticated;
revoke all on function public.user_can_edit_data_room(uuid, uuid) from public, anon, authenticated;
revoke all on function public.user_can_create_data_room(uuid, uuid) from public, anon, authenticated;
revoke all on function public.user_is_workspace_owner(uuid, uuid) from public, anon, authenticated;

grant execute on function public.user_can_access_workspace_documents(uuid, uuid) to service_role;
grant execute on function public.user_can_edit_workspace_documents(uuid, uuid) to service_role;
grant execute on function public.user_can_access_data_room(uuid, uuid) to service_role;
grant execute on function public.user_can_edit_data_room(uuid, uuid) to service_role;
grant execute on function public.user_can_create_data_room(uuid, uuid) to service_role;
grant execute on function public.user_is_workspace_owner(uuid, uuid) to service_role;
