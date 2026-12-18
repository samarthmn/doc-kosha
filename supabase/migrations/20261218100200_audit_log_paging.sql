-- Sprint 3, task 6 (Core part): audit log paging and filters.
--
-- Additive only:
-- - audit_event_is_listed(...): the audit allowlist the screen applied in the
--   browser before this sprint, moved into SQL so paging can rely on it;
-- - list_audit_events(...): one keyset page of listed entries for a document
--   or a data room, with time, action and actor filters, ordered
--   created_at desc, id desc;
-- - list_audit_actors(...): the distinct actors of the listed entries in the
--   same scope, for the actor filter;
-- - an index on audit_events (workspace_id, created_at desc, id desc).
--
-- All three functions run with the caller's rights (security invoker), so the
-- owner-only row policy on audit_events (audit_events_select_owners) stays the
-- guard: anyone else gets no rows.
--
-- Export (doc-kosha-premium) walks list_audit_events with the same filters by
-- repeating keyset pages until a page comes back shorter than its size.
--
-- Note: the index is built inside the migration, so writes to audit_events
-- wait while it builds.

set search_path = public;

-- ------------------------------------------------------------
-- 1) Index for the keyset order
-- ------------------------------------------------------------

create index if not exists audit_events_workspace_created_at_id_idx
  on public.audit_events (workspace_id, created_at desc, id desc);

-- ------------------------------------------------------------
-- 2) audit_event_is_listed(event_type, resource_type, data_room_id, metadata)
--
-- Same rules as isAllowlistedAuditEventRow in InternalAuditLogSection.tsx
-- before Sprint 3:
--   comment_* events                      always
--   documents insert/delete               always; update only when the
--                                         saved title changed (trimmed)
--   data_rooms insert                     always
--   links insert/update/delete            always
--   data_room_documents insert/delete     always
--   folders (data-room folders only)      insert/delete; update only when
--                                         the saved name changed (trimmed)
--   data_room_members insert/delete       always
--   anything else                         never
-- ------------------------------------------------------------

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
    when i.ev like 'comment\_%' then true
    when i.res = 'documents' then
      case
        when i.ev in ('insert', 'delete') then true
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
    when i.res = 'data_rooms' then i.ev = 'insert'
    when i.res = 'links' then i.ev in ('insert', 'update', 'delete')
    when i.res = 'data_room_documents' then i.ev in ('insert', 'delete')
    when i.res = 'folders' then
      case
        when p_data_room_id is null then false
        when i.ev in ('insert', 'delete') then true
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

comment on function public.audit_event_is_listed(text, text, uuid, jsonb) is
  'Whether an audit entry belongs to the owner audit log (the allowlist the screen applied before Sprint 3).';

revoke all on function public.audit_event_is_listed(text, text, uuid, jsonb) from public, anon;
grant execute on function public.audit_event_is_listed(text, text, uuid, jsonb) to authenticated, service_role;

-- ------------------------------------------------------------
-- 3) list_audit_events(...)
--
-- Scope: p_workspace_id plus p_document_id and/or p_data_room_id (at least
-- one). When both are given both must match, as on the document screen of a
-- room document.
-- Filters (all optional, combined with AND):
--   p_from                inclusive lower bound on created_at
--   p_to                  exclusive upper bound on created_at
--   p_actions             action keys from audit_event_action; null or empty
--                         means every action
--   p_actor_type          actor type; with it, p_actor_user_id and
--                         p_actor_ref must equal the entry's values (null
--                         matches null), and for viewers p_actor_email must
--                         equal the entry's lower-cased email. Pass exactly
--                         what list_audit_actors returned.
-- Paging: p_cursor_created_at and p_cursor_id (both or neither) are the last
-- row of the previous page; the next page holds the rows strictly after it in
-- the order created_at desc, id desc, so tied timestamps never repeat or go
-- missing. p_limit defaults to 50 and is capped at 200. A page shorter than
-- its size is the last one.
-- ------------------------------------------------------------

create or replace function public.list_audit_events(
  p_workspace_id uuid,
  p_document_id uuid default null,
  p_data_room_id uuid default null,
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

  if p_document_id is null and p_data_room_id is null then
    raise exception 'a document or data room scope is required' using errcode = '22023';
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
      and (p_document_id is null or e.document_id = p_document_id)
      and (p_data_room_id is null or e.data_room_id = p_data_room_id)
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

comment on function public.list_audit_events(uuid, uuid, uuid, timestamptz, timestamptz, text[], text, uuid, text, text, timestamptz, uuid, integer) is
  'One keyset page (created_at desc, id desc) of owner audit log entries for a document or data room, with time, action and actor filters. Caller''s rights: the owner-only row policy applies.';

revoke all on function public.list_audit_events(uuid, uuid, uuid, timestamptz, timestamptz, text[], text, uuid, text, text, timestamptz, uuid, integer) from public, anon;
grant execute on function public.list_audit_events(uuid, uuid, uuid, timestamptz, timestamptz, text[], text, uuid, text, text, timestamptz, uuid, integer) to authenticated, service_role;

-- ------------------------------------------------------------
-- 4) list_audit_actors(...)
--
-- The distinct actors of the listed entries in a scope (same scope rules as
-- list_audit_events), most recently active first, at most 500.
-- One actor is (actor_type, actor_user_id, actor_ref) plus, for viewers only,
-- the lower-cased email. actor_name and actor_email are the most recent
-- non-empty values seen for that actor. Pass actor_type, actor_user_id,
-- actor_ref and actor_email back to list_audit_events unchanged.
-- ------------------------------------------------------------

create or replace function public.list_audit_actors(
  p_workspace_id uuid,
  p_document_id uuid default null,
  p_data_room_id uuid default null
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

  if p_document_id is null and p_data_room_id is null then
    raise exception 'a document or data room scope is required' using errcode = '22023';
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
      and (p_document_id is null or e.document_id = p_document_id)
      and (p_data_room_id is null or e.data_room_id = p_data_room_id)
      and public.audit_event_is_listed(e.event_type, e.resource_type, e.data_room_id, e.metadata)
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

comment on function public.list_audit_actors(uuid, uuid, uuid) is
  'Distinct actors of the owner audit log entries for a document or data room, for the actor filter. Caller''s rights: the owner-only row policy applies.';

revoke all on function public.list_audit_actors(uuid, uuid, uuid) from public, anon;
grant execute on function public.list_audit_actors(uuid, uuid, uuid) to authenticated, service_role;
