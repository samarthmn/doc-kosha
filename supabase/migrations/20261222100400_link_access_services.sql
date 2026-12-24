-- Pre-AI, item 4: a link's viewer access lists for an explicit caller.
--
-- Additive only: new functions. replace_link_alc_rules and
-- replace_link_allowlist_rules (0010_audit_event_allowlist_and_data_room_access.sql)
-- are not changed; the app keeps using them with its session.
--
-- "Access lists" are the viewer rules on a link (the help article "Room,
-- folder, and document access lists"):
--   every link      allow and block lists of emails and groups
--                   (link_allowed_emails, link_allowed_groups,
--                    link_blocked_emails, link_blocked_groups)
--   room links      allow rules for the whole room, for folders and for
--                   documents (the six link_alc_allowed_* tables)
-- Members' access to rooms (/api/data-rooms/access) is not part of this.
--
-- The server service (src/modules/public-links/server/linkAccessService.ts)
-- calls these through the service role:
--
--   link_access_rules(link_id)      the lists, never a group's members
--   link_access_overlap(ws, link)   emails both allowed and blocked
--   service_get_link_access(...)    read, for a user who may read the link
--   service_change_link_access(...) grant or revoke entries, one transaction
--
-- The change function repeats the checks of replace_link_alc_rules and
-- replace_link_allowlist_rules for the named user instead of auth.uid():
-- the link is in the workspace; the user may edit the link's target
-- (user_can_edit_link_target from 20261222100300_link_services.sql, the same
-- rule as can_edit_data_room / can_edit_workspace_documents); every folder
-- and document is in the workspace and in the link's room; no email may be
-- both allowed and blocked (directly or through a group). It also checks
-- that every group is one of the workspace's groups; a group from anywhere
-- else is refused with the same answer as a group that does not exist, and
-- no answer ever lists a group's members.
--
-- A grant or revoke is written to the same tables the viewer reads
-- (src/server/linkAllowlist.ts, src/server/linkAlc.ts), so it applies from
-- the viewer's next resolve.
--
-- Weakening: a revoke that removes a block entry, empties the allow list or
-- removes the last room, folder or document rule makes the link easier to
-- open. It needs p_allow_weaken (the caller's canWeakenGates); otherwise
-- nothing is written. A grant never weakens: adding to an allow list grants
-- the named viewer, and a new list or block entry only restricts.
--
-- Audit: the Core audit trigger skips these tables, so the function writes
-- one audit_events row per entry that changed, naming the actor (the same
-- columns the trigger fills) and the link, folder or document:
--   event_type   link_access_granted | link_access_revoked
--   resource     links / the link id, with data_room_id and document_id
--   metadata     link_id, list, scope, folder_id or document_id, subject
--                and the email or group id (never a secret)
-- The owner audit screen lists only the entries it always listed, so these
-- rows are recorded but not shown there.

set search_path = public, auth;

-- ------------------------------------------------------------
-- 1) The lists of a link
-- ------------------------------------------------------------

create or replace function public.link_access_rules(p_link_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'kind', case when l.data_room_id is not null then 'data_room' else 'document' end,
    'link_id', l.id,
    'document_id', l.document_id,
    'data_room_id', l.data_room_id,
    'allowed', jsonb_build_object(
      'emails', coalesce((
        select jsonb_agg(x.email order by x.email)
        from public.link_allowed_emails x where x.link_id = l.id
      ), '[]'::jsonb),
      'group_ids', coalesce((
        select jsonb_agg(x.group_id order by x.group_id)
        from public.link_allowed_groups x where x.link_id = l.id
      ), '[]'::jsonb)
    ),
    'blocked', jsonb_build_object(
      'emails', coalesce((
        select jsonb_agg(x.email order by x.email)
        from public.link_blocked_emails x where x.link_id = l.id
      ), '[]'::jsonb),
      'group_ids', coalesce((
        select jsonb_agg(x.group_id order by x.group_id)
        from public.link_blocked_groups x where x.link_id = l.id
      ), '[]'::jsonb)
    ),
    'room', case when l.data_room_id is null then null else jsonb_build_object(
      'emails', coalesce((
        select jsonb_agg(x.email order by x.email)
        from public.link_alc_allowed_emails x where x.link_id = l.id
      ), '[]'::jsonb),
      'group_ids', coalesce((
        select jsonb_agg(x.group_id order by x.group_id)
        from public.link_alc_allowed_groups x where x.link_id = l.id
      ), '[]'::jsonb)
    ) end,
    'folders', case when l.data_room_id is null then '[]'::jsonb else coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'folder_id', ids.folder_id,
          'emails', coalesce((
            select jsonb_agg(x.email order by x.email)
            from public.link_alc_allowed_folders_emails x
            where x.link_id = l.id and x.folder_id = ids.folder_id
          ), '[]'::jsonb),
          'group_ids', coalesce((
            select jsonb_agg(x.group_id order by x.group_id)
            from public.link_alc_allowed_folders_groups x
            where x.link_id = l.id and x.folder_id = ids.folder_id
          ), '[]'::jsonb)
        )
        order by ids.folder_id
      )
      from (
        select x.folder_id from public.link_alc_allowed_folders_emails x where x.link_id = l.id
        union
        select x.folder_id from public.link_alc_allowed_folders_groups x where x.link_id = l.id
      ) ids
    ), '[]'::jsonb) end,
    'documents', case when l.data_room_id is null then '[]'::jsonb else coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'document_id', ids.document_id,
          'emails', coalesce((
            select jsonb_agg(x.email order by x.email)
            from public.link_alc_allowed_documents_emails x
            where x.link_id = l.id and x.document_id = ids.document_id
          ), '[]'::jsonb),
          'group_ids', coalesce((
            select jsonb_agg(x.group_id order by x.group_id)
            from public.link_alc_allowed_documents_groups x
            where x.link_id = l.id and x.document_id = ids.document_id
          ), '[]'::jsonb)
        )
        order by ids.document_id
      )
      from (
        select x.document_id from public.link_alc_allowed_documents_emails x where x.link_id = l.id
        union
        select x.document_id from public.link_alc_allowed_documents_groups x where x.link_id = l.id
      ) ids
    ), '[]'::jsonb) end
  )
  from public.links l
  where l.id = p_link_id;
$$;

comment on function public.link_access_rules(uuid) is
  'A link''s viewer access lists: allow and block lists, and for a room link its room, folder and document rules. Group ids only, never members. Service role only.';

-- ------------------------------------------------------------
-- 2) Emails both allowed and blocked
--
-- Allowed: the link's allow list and every room rule, directly or through a
-- group. Blocked: the block list, directly or through a group. is_direct is
-- true when the email is named directly on both sides, so it may be shown;
-- an overlap through a group is never shown, as that would reveal a member.
-- ------------------------------------------------------------

create or replace function public.link_access_overlap(
  p_workspace_id uuid,
  p_link_id uuid
)
returns table (overlap_email text, is_direct boolean)
language sql
stable
security definer
set search_path = ''
as $$
  with blocked_direct as (
    select lower(trim(x.email)) as email
    from public.link_blocked_emails x
    where x.link_id = p_link_id
  ),
  blocked_via_group as (
    select lower(trim(ge.email)) as email
    from public.link_blocked_groups g
    join public.workspace_user_group_emails ge
      on ge.group_id = g.group_id and ge.workspace_id = p_workspace_id
    where g.link_id = p_link_id
  ),
  allowed_direct as (
    select lower(trim(x.email)) as email from public.link_allowed_emails x where x.link_id = p_link_id
    union
    select lower(trim(x.email)) from public.link_alc_allowed_emails x where x.link_id = p_link_id
    union
    select lower(trim(x.email)) from public.link_alc_allowed_folders_emails x where x.link_id = p_link_id
    union
    select lower(trim(x.email)) from public.link_alc_allowed_documents_emails x where x.link_id = p_link_id
  ),
  allowed_group_ids as (
    select x.group_id from public.link_allowed_groups x where x.link_id = p_link_id
    union
    select x.group_id from public.link_alc_allowed_groups x where x.link_id = p_link_id
    union
    select x.group_id from public.link_alc_allowed_folders_groups x where x.link_id = p_link_id
    union
    select x.group_id from public.link_alc_allowed_documents_groups x where x.link_id = p_link_id
  ),
  allowed_via_group as (
    select lower(trim(ge.email)) as email
    from allowed_group_ids g
    join public.workspace_user_group_emails ge
      on ge.group_id = g.group_id and ge.workspace_id = p_workspace_id
  ),
  allowed as (
    select email from allowed_direct
    union
    select email from allowed_via_group
  ),
  blocked as (
    select email from blocked_direct
    union
    select email from blocked_via_group
  ),
  overlap as (
    select email from allowed
    intersect
    select email from blocked
  )
  select
    o.email,
    exists (select 1 from allowed_direct a where a.email = o.email)
      and exists (select 1 from blocked_direct b where b.email = o.email)
  from overlap o
  where char_length(o.email) > 0;
$$;

comment on function public.link_access_overlap(uuid, uuid) is
  'Emails both allowed and blocked on a link, directly or through a group; is_direct when named directly on both sides. Service role only.';

-- ------------------------------------------------------------
-- 3) Read
-- ------------------------------------------------------------

create or replace function public.service_get_link_access(
  p_user_id uuid,
  p_workspace_id uuid,
  p_link_id uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_link public.links;
begin
  if p_user_id is null or p_workspace_id is null or p_link_id is null then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT',
      'message', 'The link is not valid.');
  end if;

  select * into v_link
  from public.links l
  where l.id = p_link_id
    and l.workspace_id = p_workspace_id;
  if not found
    or not public.user_can_read_link_target(p_user_id, p_workspace_id, v_link.document_id, v_link.data_room_id) then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND',
      'message', 'Link not found');
  end if;

  return jsonb_build_object('ok', true, 'rules', public.link_access_rules(p_link_id));
end;
$$;

comment on function public.service_get_link_access(uuid, uuid, uuid) is
  'A link''s viewer access lists for a user who may read the link. Service role only.';

-- ------------------------------------------------------------
-- 4) Grant or revoke
--
-- p_entries: a JSON array of 1 to 100 entries, each
--   { "list": "allow" | "block",
--     "scope": "link" | "room" | "folder" | "document",
--     "target_id": folder or document id (folder and document scopes only),
--     "subject": "email" | "group",
--     "value": the email (lower case) or the group id }
-- "block" is for the link scope; room, folder and document scopes are for
-- room links. Everything is checked before anything is written; then all
-- entries apply in one transaction, or none do.
-- ------------------------------------------------------------

create or replace function public.service_change_link_access(
  p_user_id uuid,
  p_workspace_id uuid,
  p_actor jsonb,
  p_link_id uuid,
  p_mode text,
  p_entries jsonb,
  p_allow_weaken boolean default false
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_max_entries constant integer := 100;
  c_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  c_email_re constant text := '^[^[:space:]@]+@[^[:space:]@]+$';
  v_link public.links;
  v_room_id uuid;
  v_entry jsonb;
  v_list text;
  v_scope text;
  v_subject text;
  v_value text;
  v_target_text text;
  v_target uuid;
  v_email text;
  v_group uuid;
  v_count integer;
  v_changed integer := 0;
  v_allow_before integer;
  v_allow_after integer;
  v_alc_before integer;
  v_alc_after integer;
  v_block_removed integer := 0;
  v_weakened text[] := array[]::text[];
  v_overlap_before text[];
  v_new_overlap text[];
  v_new_direct text[];
  v_actor_type text;
  v_actor_ref text := null;
  v_actor_user uuid := null;
  v_actor_name text := null;
  v_actor_email text := null;
  v_fail jsonb := null;
begin
  if p_user_id is null or p_workspace_id is null or p_link_id is null
    or p_mode is null or p_mode not in ('grant', 'revoke') then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT',
      'message', 'The access change is not valid.');
  end if;
  if not public.link_service_actor_ok(p_user_id, p_actor) then
    return jsonb_build_object('ok', false, 'code', 'INVALID_ACTOR',
      'message', 'The caller is not valid.');
  end if;
  if p_entries is null or jsonb_typeof(p_entries) <> 'array'
    or jsonb_array_length(p_entries) = 0
    or jsonb_array_length(p_entries) > c_max_entries then
    return jsonb_build_object('ok', false, 'code', 'INVALID_INPUT',
      'message', 'Send between 1 and 100 entries.');
  end if;

  -- One change at a time per link.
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
      'message', 'You cannot change who may open this link.');
  end if;

  -- Check every entry before writing anything.
  for v_entry in select e.value from jsonb_array_elements(p_entries) e loop
    if jsonb_typeof(v_entry) <> 'object' then
      return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
        'message', 'An access entry is not valid.');
    end if;
    v_list := v_entry->>'list';
    v_scope := v_entry->>'scope';
    v_subject := v_entry->>'subject';
    v_value := v_entry->>'value';
    v_target_text := nullif(v_entry->>'target_id', '');

    if v_list is null or v_list not in ('allow', 'block')
      or v_scope is null or v_scope not in ('link', 'room', 'folder', 'document')
      or v_subject is null or v_subject not in ('email', 'group')
      or v_value is null then
      return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
        'message', 'An access entry is not valid.');
    end if;
    if v_list = 'block' and v_scope <> 'link' then
      return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
        'message', 'A block list applies to the whole link.');
    end if;
    if v_scope in ('room', 'folder', 'document') and v_link.data_room_id is null then
      return jsonb_build_object('ok', false, 'code', 'INVALID_SCOPE',
        'message', 'Room, folder and document rules apply to data room links only.');
    end if;

    if v_scope in ('folder', 'document') then
      if v_target_text is null or v_target_text !~* c_uuid_re then
        return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
          'message', 'An access entry is not valid.');
      end if;
      v_target := v_target_text::uuid;
      if v_scope = 'folder' and not exists (
        select 1 from public.folders f
        where f.id = v_target
          and f.workspace_id = p_workspace_id
          and f.data_room_id = v_link.data_room_id
      ) then
        return jsonb_build_object('ok', false, 'code', 'TARGET_NOT_FOUND',
          'message', 'One or more folders were not found in this data room.');
      end if;
      if v_scope = 'document' and not exists (
        select 1 from public.documents d
        where d.id = v_target
          and d.workspace_id = p_workspace_id
          and d.data_room_id = v_link.data_room_id
      ) then
        return jsonb_build_object('ok', false, 'code', 'TARGET_NOT_FOUND',
          'message', 'One or more documents were not found in this data room.');
      end if;
    elsif v_target_text is not null then
      return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
        'message', 'An access entry is not valid.');
    end if;

    if v_subject = 'email' then
      if v_value <> lower(trim(v_value)) or char_length(v_value) > 320
        or v_value !~ c_email_re then
        return jsonb_build_object('ok', false, 'code', 'INVALID_ENTRY',
          'message', 'An email address is not valid.');
      end if;
    else
      -- Same answer for a group that does not exist and for another
      -- workspace's group, and nothing about its members.
      if v_value !~* c_uuid_re then
        return jsonb_build_object('ok', false, 'code', 'GROUP_NOT_FOUND',
          'message', 'One or more groups were not found in this workspace.');
      end if;
      v_group := v_value::uuid;
      if not exists (
        select 1 from public.workspace_user_groups g
        where g.id = v_group
          and g.workspace_id = p_workspace_id
      ) then
        return jsonb_build_object('ok', false, 'code', 'GROUP_NOT_FOUND',
          'message', 'One or more groups were not found in this workspace.');
      end if;
    end if;
  end loop;

  perform public.set_audit_actor(p_actor);

  -- Actor columns, as record_audit_event_from_trigger fills them.
  v_actor_type := p_actor->>'type';
  if v_actor_type = 'member' then
    select nullif(trim(both from coalesce(p.full_name, '')), ''), u.email
      into v_actor_name, v_actor_email
    from auth.users u
    left join public.profiles p on p.id = u.id
    where u.id = p_user_id;
    if found then
      v_actor_user := p_user_id;
    else
      v_actor_type := 'unknown';
      v_actor_name := null;
      v_actor_email := null;
    end if;
  else
    v_actor_ref := p_actor->>'ref';
  end if;

  v_room_id := coalesce(
    v_link.data_room_id,
    (select d.data_room_id from public.documents d where d.id = v_link.document_id)
  );

  select
    (select count(*) from public.link_allowed_emails x where x.link_id = p_link_id)
    + (select count(*) from public.link_allowed_groups x where x.link_id = p_link_id),
    (select count(*) from public.link_alc_allowed_emails x where x.link_id = p_link_id)
    + (select count(*) from public.link_alc_allowed_groups x where x.link_id = p_link_id)
    + (select count(*) from public.link_alc_allowed_folders_emails x where x.link_id = p_link_id)
    + (select count(*) from public.link_alc_allowed_folders_groups x where x.link_id = p_link_id)
    + (select count(*) from public.link_alc_allowed_documents_emails x where x.link_id = p_link_id)
    + (select count(*) from public.link_alc_allowed_documents_groups x where x.link_id = p_link_id)
  into v_allow_before, v_alc_before;

  v_overlap_before := array(
    select o.overlap_email from public.link_access_overlap(p_workspace_id, p_link_id) o
  );

  begin
    for v_entry in select e.value from jsonb_array_elements(p_entries) e loop
      v_list := v_entry->>'list';
      v_scope := v_entry->>'scope';
      v_subject := v_entry->>'subject';
      v_target := null;
      if v_scope in ('folder', 'document') then
        v_target := (v_entry->>'target_id')::uuid;
      end if;
      v_email := null;
      v_group := null;
      if v_subject = 'email' then
        v_email := v_entry->>'value';
      else
        v_group := (v_entry->>'value')::uuid;
      end if;
      v_count := 0;

      if p_mode = 'grant' then
        if v_scope = 'link' and v_list = 'allow' and v_email is not null then
          insert into public.link_allowed_emails (workspace_id, link_id, email, created_by)
          values (p_workspace_id, p_link_id, v_email, p_user_id) on conflict do nothing;
        elsif v_scope = 'link' and v_list = 'allow' then
          insert into public.link_allowed_groups (workspace_id, link_id, group_id, created_by)
          values (p_workspace_id, p_link_id, v_group, p_user_id) on conflict do nothing;
        elsif v_scope = 'link' and v_email is not null then
          insert into public.link_blocked_emails (workspace_id, link_id, email, created_by)
          values (p_workspace_id, p_link_id, v_email, p_user_id) on conflict do nothing;
        elsif v_scope = 'link' then
          insert into public.link_blocked_groups (workspace_id, link_id, group_id, created_by)
          values (p_workspace_id, p_link_id, v_group, p_user_id) on conflict do nothing;
        elsif v_scope = 'room' and v_email is not null then
          insert into public.link_alc_allowed_emails (workspace_id, link_id, email, created_by)
          values (p_workspace_id, p_link_id, v_email, p_user_id) on conflict do nothing;
        elsif v_scope = 'room' then
          insert into public.link_alc_allowed_groups (workspace_id, link_id, group_id, created_by)
          values (p_workspace_id, p_link_id, v_group, p_user_id) on conflict do nothing;
        elsif v_scope = 'folder' and v_email is not null then
          insert into public.link_alc_allowed_folders_emails (workspace_id, link_id, folder_id, email, created_by)
          values (p_workspace_id, p_link_id, v_target, v_email, p_user_id) on conflict do nothing;
        elsif v_scope = 'folder' then
          insert into public.link_alc_allowed_folders_groups (workspace_id, link_id, folder_id, group_id, created_by)
          values (p_workspace_id, p_link_id, v_target, v_group, p_user_id) on conflict do nothing;
        elsif v_email is not null then
          insert into public.link_alc_allowed_documents_emails (workspace_id, link_id, document_id, email, created_by)
          values (p_workspace_id, p_link_id, v_target, v_email, p_user_id) on conflict do nothing;
        else
          insert into public.link_alc_allowed_documents_groups (workspace_id, link_id, document_id, group_id, created_by)
          values (p_workspace_id, p_link_id, v_target, v_group, p_user_id) on conflict do nothing;
        end if;
      else
        if v_scope = 'link' and v_list = 'allow' and v_email is not null then
          delete from public.link_allowed_emails x where x.link_id = p_link_id and x.email = v_email;
        elsif v_scope = 'link' and v_list = 'allow' then
          delete from public.link_allowed_groups x where x.link_id = p_link_id and x.group_id = v_group;
        elsif v_scope = 'link' and v_email is not null then
          delete from public.link_blocked_emails x where x.link_id = p_link_id and x.email = v_email;
        elsif v_scope = 'link' then
          delete from public.link_blocked_groups x where x.link_id = p_link_id and x.group_id = v_group;
        elsif v_scope = 'room' and v_email is not null then
          delete from public.link_alc_allowed_emails x where x.link_id = p_link_id and x.email = v_email;
        elsif v_scope = 'room' then
          delete from public.link_alc_allowed_groups x where x.link_id = p_link_id and x.group_id = v_group;
        elsif v_scope = 'folder' and v_email is not null then
          delete from public.link_alc_allowed_folders_emails x
          where x.link_id = p_link_id and x.folder_id = v_target and x.email = v_email;
        elsif v_scope = 'folder' then
          delete from public.link_alc_allowed_folders_groups x
          where x.link_id = p_link_id and x.folder_id = v_target and x.group_id = v_group;
        elsif v_email is not null then
          delete from public.link_alc_allowed_documents_emails x
          where x.link_id = p_link_id and x.document_id = v_target and x.email = v_email;
        else
          delete from public.link_alc_allowed_documents_groups x
          where x.link_id = p_link_id and x.document_id = v_target and x.group_id = v_group;
        end if;
      end if;
      get diagnostics v_count = row_count;

      if v_count > 0 then
        v_changed := v_changed + 1;
        if p_mode = 'revoke' and v_list = 'block' then
          v_block_removed := v_block_removed + v_count;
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
          v_actor_user,
          v_actor_name,
          v_actor_email,
          case when p_mode = 'grant' then 'link_access_granted' else 'link_access_revoked' end,
          'links',
          p_link_id,
          v_room_id,
          case when v_scope = 'document' then v_target else v_link.document_id end,
          jsonb_strip_nulls(jsonb_build_object(
            'link_id', p_link_id,
            'list', v_list,
            'scope', v_scope,
            'folder_id', case when v_scope = 'folder' then v_target end,
            'document_id', case when v_scope = 'document' then v_target end,
            'subject', v_subject,
            'email', v_email,
            'group_id', v_group
          )),
          v_actor_type,
          v_actor_ref
        );
      end if;
    end loop;

    if p_mode = 'revoke' then
      select
        (select count(*) from public.link_allowed_emails x where x.link_id = p_link_id)
        + (select count(*) from public.link_allowed_groups x where x.link_id = p_link_id),
        (select count(*) from public.link_alc_allowed_emails x where x.link_id = p_link_id)
        + (select count(*) from public.link_alc_allowed_groups x where x.link_id = p_link_id)
        + (select count(*) from public.link_alc_allowed_folders_emails x where x.link_id = p_link_id)
        + (select count(*) from public.link_alc_allowed_folders_groups x where x.link_id = p_link_id)
        + (select count(*) from public.link_alc_allowed_documents_emails x where x.link_id = p_link_id)
        + (select count(*) from public.link_alc_allowed_documents_groups x where x.link_id = p_link_id)
      into v_allow_after, v_alc_after;

      if v_block_removed > 0 then
        v_weakened := v_weakened || 'block_entry_removed'::text;
      end if;
      if v_allow_before > 0 and v_allow_after = 0 then
        v_weakened := v_weakened || 'allow_list_removed'::text;
      end if;
      if v_alc_before > 0 and v_alc_after = 0 then
        v_weakened := v_weakened || 'room_rules_removed'::text;
      end if;

      if cardinality(v_weakened) > 0 and not coalesce(p_allow_weaken, false) then
        v_fail := jsonb_build_object('ok', false, 'code', 'WEAKENING_NOT_ALLOWED',
          'message', 'This change would make the link easier to open. It needs permission to weaken link gates.',
          'reasons', to_jsonb(v_weakened));
        raise exception 'weakening not allowed' using errcode = 'DKA01';
      end if;
    else
      select
        coalesce(array_agg(o.overlap_email order by o.overlap_email), array[]::text[]),
        coalesce(array_agg(o.overlap_email order by o.overlap_email) filter (where o.is_direct), array[]::text[])
      into v_new_overlap, v_new_direct
      from public.link_access_overlap(p_workspace_id, p_link_id) o
      where not (o.overlap_email = any(v_overlap_before));

      if cardinality(v_new_overlap) > 0 then
        v_fail := jsonb_build_object('ok', false, 'code', 'OVERLAPPING_RULES',
          'message', case
            when cardinality(v_new_direct) > 0 then
              'These emails would be both allowed and blocked: '
              || array_to_string(v_new_direct[1:6], ', ')
              || '. Revoke one of the rules first.'
            else
              'A group in this change shares people with the other list. Revoke one of the rules first.'
          end);
        raise exception 'overlapping rules' using errcode = 'DKA01';
      end if;
    end if;
  exception when sqlstate 'DKA01' then
    -- Everything in this block (rows and audit entries) is undone.
    return v_fail;
  end;

  return jsonb_build_object(
    'ok', true,
    'changed', v_changed > 0,
    'changed_entries', v_changed,
    'weakened', to_jsonb(v_weakened),
    'rules', public.link_access_rules(p_link_id)
  );
end;
$$;

comment on function public.service_change_link_access(uuid, uuid, jsonb, uuid, text, jsonb, boolean) is
  'Grants or revokes viewer access-list entries on a link for an explicit caller, with the checks of replace_link_alc_rules and replace_link_allowlist_rules for the named user; refuses a weakening revoke without p_allow_weaken; writes one audit row per changed entry. Service role only.';

-- ------------------------------------------------------------
-- 5) Owner and grants: service role only
-- ------------------------------------------------------------

alter function public.link_access_rules(uuid) owner to postgres;
alter function public.link_access_overlap(uuid, uuid) owner to postgres;
alter function public.service_get_link_access(uuid, uuid, uuid) owner to postgres;
alter function public.service_change_link_access(uuid, uuid, jsonb, uuid, text, jsonb, boolean) owner to postgres;

revoke all on function public.link_access_rules(uuid) from public, anon, authenticated;
revoke all on function public.link_access_overlap(uuid, uuid) from public, anon, authenticated;
revoke all on function public.service_get_link_access(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.service_change_link_access(uuid, uuid, jsonb, uuid, text, jsonb, boolean) from public, anon, authenticated;

grant execute on function public.link_access_rules(uuid) to service_role;
grant execute on function public.link_access_overlap(uuid, uuid) to service_role;
grant execute on function public.service_get_link_access(uuid, uuid, uuid) to service_role;
grant execute on function public.service_change_link_access(uuid, uuid, jsonb, uuid, text, jsonb, boolean) to service_role;
