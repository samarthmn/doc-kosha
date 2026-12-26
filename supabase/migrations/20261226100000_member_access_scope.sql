-- Member access follows documents and data rooms.
--
-- One rule decides whether a person may open a document, the same one the
-- documents policy uses: with documents_access for the workspace's own
-- documents, and with access to the room for a room's documents. Everything
-- that belongs to a document or a room follows it here:
--   1) kept versions and comments;
--   2) analytics, NDA signatures, feedback and questions;
--   3) each link's access lists;
--   4) the analytics functions the screens call.
-- Writing follows it too: a link, a room's file list, a kept version and an
-- access list name only what the person may edit, in the row's own workspace,
-- and a public link opens only a document of its own workspace.
-- User groups and link presets, which hold email addresses, are for the people
-- who may edit a link's access: the owner, document editors and room editors.
--
-- The workspace owner reads everything, as before, and so does the service
-- role. A member with access to every document and room keeps the totals of
-- files and links that were deleted.
--
-- The set-returning helpers let a policy or a query work out the person's
-- documents once, not once per row: analytics tables and rooms can be large.
--
-- Additive for stored data: functions and policies only.

-- 1. The rule ------------------------------------------------------------------

-- May the signed-in person open this document of this workspace?
create or replace function public.can_access_document(ws uuid, doc_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.documents document
    where document.id = doc_id
      and document.workspace_id = ws
      and case
        when document.data_room_id is null
          then public.can_access_workspace_documents(ws)
        else public.can_access_data_room(ws, document.data_room_id)
      end
  );
$$;

-- May the signed-in person change this document?
create or replace function public.can_edit_document(ws uuid, doc_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.documents document
    where document.id = doc_id
      and document.workspace_id = ws
      and case
        when document.data_room_id is null
          then public.can_edit_workspace_documents(ws)
        else public.can_edit_data_room(ws, document.data_room_id)
      end
  );
$$;

-- May the signed-in person change this room, and is it this workspace's room?
create or replace function public.can_edit_workspace_data_room(ws uuid, room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.data_rooms room
    where room.id = room_id
      and room.workspace_id = ws
  )
  and public.can_edit_data_room(ws, room_id);
$$;

-- Workspaces where the signed-in person reads every record: their own, and
-- those where they may open the workspace's documents and every room.
create or replace function public.whole_access_workspace_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select workspace.id
  from public.workspaces workspace
  where workspace.created_by = auth.uid()
  union
  select member.workspace_id
  from public.workspace_members member
  where member.user_id = auth.uid()
    and member.documents_access in ('viewer'::public.access_level, 'editor'::public.access_level)
    and member.data_rooms_access_all in ('viewer'::public.access_level, 'editor'::public.access_level)
    and public.workspace_has_entitlement(member.workspace_id);
$$;

-- The same for one workspace; the service role always passes.
create or replace function public.can_access_whole_workspace(ws uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_workspace_role(ws, array['owner'])
    or ws in (select public.whole_access_workspace_ids());
$$;

-- Workspaces where the signed-in person may edit the access of some link.
create or replace function public.link_editor_workspace_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select workspace.id
  from public.workspaces workspace
  where workspace.created_by = auth.uid()
  union
  select member.workspace_id
  from public.workspace_members member
  where member.user_id = auth.uid()
    and (
      member.documents_access = 'editor'::public.access_level
      or member.data_rooms_access_all = 'editor'::public.access_level
      or exists (
        select 1
        from public.data_room_members room_member
        where room_member.workspace_id = member.workspace_id
          and room_member.user_id = member.user_id
          and room_member.access_level = 'editor'::public.access_level
      )
    )
    and public.workspace_has_entitlement(member.workspace_id);
$$;

-- The rooms the signed-in person may open, in one workspace or in all theirs.
-- This helper and the two below name the workspace with each id, and a policy
-- compares both: views and feedback outlive the item they belong to, so an id
-- alone does not say whose they are.
create or replace function public.accessible_data_room_ids(p_workspace_id uuid default null)
returns table (workspace_id uuid, id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  with workspace as materialized (
    select w.id
    from public.workspaces w
    where w.created_by = auth.uid()
      and (p_workspace_id is null or w.id = p_workspace_id)
    union
    select member.workspace_id
    from public.workspace_members member
    where member.user_id = auth.uid()
      and (p_workspace_id is null or member.workspace_id = p_workspace_id)
  )
  select room.workspace_id, room.id
  from workspace
  join public.data_rooms room on room.workspace_id = workspace.id
  where public.can_access_data_room(room.workspace_id, room.id);
$$;

-- The documents the signed-in person may open, by the rule above.
create or replace function public.accessible_document_ids(p_workspace_id uuid default null)
returns table (workspace_id uuid, id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  with workspace as materialized (
    select w.id
    from public.workspaces w
    where w.created_by = auth.uid()
      and (p_workspace_id is null or w.id = p_workspace_id)
    union
    select member.workspace_id
    from public.workspace_members member
    where member.user_id = auth.uid()
      and (p_workspace_id is null or member.workspace_id = p_workspace_id)
  ),
  library as materialized (
    select workspace.id
    from workspace
    where public.can_access_workspace_documents(workspace.id)
  ),
  room as materialized (
    select data_room.id, data_room.workspace_id
    from public.data_rooms data_room
    where data_room.id in (
      select open_room.id
      from public.accessible_data_room_ids(p_workspace_id) open_room
    )
  )
  select document.workspace_id, document.id
  from library
  join public.documents document on document.workspace_id = library.id
  where document.data_room_id is null
  union all
  select document.workspace_id, document.id
  from room
  join public.documents document
    on document.data_room_id = room.id
   and document.workspace_id = room.workspace_id;
$$;

-- The links whose document or room the signed-in person may open.
create or replace function public.accessible_link_ids(p_workspace_id uuid default null)
returns table (workspace_id uuid, id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  select link.workspace_id, link.id
  from public.accessible_data_room_ids(p_workspace_id) room
  join public.links link
    on link.data_room_id = room.id
   and link.workspace_id = room.workspace_id
  union
  select link.workspace_id, link.id
  from public.accessible_document_ids(p_workspace_id) document
  join public.links link
    on link.document_id = document.id
   and link.workspace_id = document.workspace_id;
$$;

revoke execute on function
  public.can_access_document(uuid, uuid),
  public.can_edit_document(uuid, uuid),
  public.can_edit_workspace_data_room(uuid, uuid),
  public.whole_access_workspace_ids(),
  public.can_access_whole_workspace(uuid),
  public.link_editor_workspace_ids(),
  public.accessible_data_room_ids(uuid),
  public.accessible_document_ids(uuid),
  public.accessible_link_ids(uuid)
from public, anon, authenticated;

-- Policies run as the person who asks, so they need the helpers they call.
-- Each answers only about that person's own access.
grant execute on function
  public.can_access_document(uuid, uuid),
  public.can_edit_document(uuid, uuid),
  public.can_edit_workspace_data_room(uuid, uuid),
  public.whole_access_workspace_ids(),
  public.link_editor_workspace_ids(),
  public.accessible_data_room_ids(uuid),
  public.accessible_document_ids(uuid),
  public.accessible_link_ids(uuid)
to authenticated, service_role;

grant execute on function public.can_access_whole_workspace(uuid) to service_role;

-- 2. Versions and comments -------------------------------------------------------

drop policy if exists document_versions_select on public.document_versions;
create policy document_versions_select on public.document_versions
  for select to authenticated
  using (public.can_access_document(workspace_id, document_id));

drop policy if exists document_versions_write on public.document_versions;
create policy document_versions_write on public.document_versions
  for all to authenticated
  using (public.can_edit_document(workspace_id, document_id))
  with check (
    public.can_edit_document(workspace_id, document_id)
    and (
      source_scope_data_room_id is null
      or public.can_edit_workspace_data_room(workspace_id, source_scope_data_room_id)
    )
  );

drop policy if exists comment_threads_select_members on public.comment_threads;
create policy comment_threads_select_members on public.comment_threads
  for select to authenticated
  using (
    public.has_workspace_role(workspace_id, array['owner'])
    or public.can_access_document(workspace_id, document_id)
  );

-- A message is read with its thread.
drop policy if exists comment_messages_select_members on public.comment_messages;
create policy comment_messages_select_members on public.comment_messages
  for select to authenticated
  using (
    exists (
      select 1
      from public.comment_threads thread
      where thread.id = comment_messages.thread_id
        and thread.workspace_id = comment_messages.workspace_id
    )
  );

-- 3. Viewer data ----------------------------------------------------------------
--
-- What came through a room's link stays with the room after its file is gone.

drop policy if exists nda_signatures_select_members on public.nda_signatures;
create policy nda_signatures_select_members on public.nda_signatures
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, document_id) in (select workspace_id, id from public.accessible_document_ids())
    or (workspace_id, data_room_id) in (select workspace_id, id from public.accessible_data_room_ids())
  );

drop policy if exists feedback_select_members on public.feedback;
create policy feedback_select_members on public.feedback
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (resource_type = 'document' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_document_ids()))
    or (resource_type = 'data_room' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_data_room_ids()))
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists qas_select_members on public.qas;
create policy qas_select_members on public.qas
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (resource_type = 'document' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_document_ids()))
    or (resource_type = 'data_room' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_data_room_ids()))
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_v2_resources_daily_select_members on public.analytics_v2_resources_daily;
create policy analytics_v2_resources_daily_select_members on public.analytics_v2_resources_daily
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (resource_type = 'document' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_document_ids()))
    or (resource_type = 'data_room' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_data_room_ids()))
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_v2_resource_viewers_daily_select_members on public.analytics_v2_resource_viewers_daily;
create policy analytics_v2_resource_viewers_daily_select_members on public.analytics_v2_resource_viewers_daily
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (resource_type = 'document' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_document_ids()))
    or (resource_type = 'data_room' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_data_room_ids()))
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_v2_viewer_state_select_members on public.analytics_v2_viewer_state;
create policy analytics_v2_viewer_state_select_members on public.analytics_v2_viewer_state
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (resource_type = 'document' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_document_ids()))
    or (resource_type = 'data_room' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_data_room_ids()))
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_resources_select_members on public.analytics_resources;
create policy analytics_resources_select_members on public.analytics_resources
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (resource_type = 'document' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_document_ids()))
    or (resource_type = 'data_room' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_data_room_ids()))
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_resource_viewers_select_members on public.analytics_resource_viewers;
create policy analytics_resource_viewers_select_members on public.analytics_resource_viewers
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (resource_type = 'document' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_document_ids()))
    or (resource_type = 'data_room' and (workspace_id, resource_id) in (select workspace_id, id from public.accessible_data_room_ids()))
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_v2_document_pages_daily_select_members on public.analytics_v2_document_pages_daily;
create policy analytics_v2_document_pages_daily_select_members on public.analytics_v2_document_pages_daily
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, document_id) in (select workspace_id, id from public.accessible_document_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_v2_session_pages_daily_select_members on public.analytics_v2_session_pages_daily;
create policy analytics_v2_session_pages_daily_select_members on public.analytics_v2_session_pages_daily
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, document_id) in (select workspace_id, id from public.accessible_document_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_v2_media_sections_daily_select_members on public.analytics_v2_media_sections_daily;
create policy analytics_v2_media_sections_daily_select_members on public.analytics_v2_media_sections_daily
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, document_id) in (select workspace_id, id from public.accessible_document_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_v2_viewer_pages_daily_select_members on public.analytics_v2_viewer_pages_daily;
create policy analytics_v2_viewer_pages_daily_select_members on public.analytics_v2_viewer_pages_daily
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, document_id) in (select workspace_id, id from public.accessible_document_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_document_pages_select_members on public.analytics_document_pages;
create policy analytics_document_pages_select_members on public.analytics_document_pages
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, document_id) in (select workspace_id, id from public.accessible_document_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_media_sections_select_members on public.analytics_media_sections;
create policy analytics_media_sections_select_members on public.analytics_media_sections
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, document_id) in (select workspace_id, id from public.accessible_document_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_viewer_pages_select_members on public.analytics_viewer_pages;
create policy analytics_viewer_pages_select_members on public.analytics_viewer_pages
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, document_id) in (select workspace_id, id from public.accessible_document_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_v2_document_country_daily_select_members on public.analytics_v2_document_country_daily;
create policy analytics_v2_document_country_daily_select_members on public.analytics_v2_document_country_daily
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, document_id) in (select workspace_id, id from public.accessible_document_ids())
  );

drop policy if exists analytics_v2_link_country_daily_select_members on public.analytics_v2_link_country_daily;
create policy analytics_v2_link_country_daily_select_members on public.analytics_v2_link_country_daily
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists analytics_link_country_views_select_members on public.analytics_link_country_views;
create policy analytics_link_country_views_select_members on public.analytics_link_country_views
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

-- Totals of the whole workspace, which name no document.
drop policy if exists analytics_document_country_views_select_members on public.analytics_document_country_views;
create policy analytics_document_country_views_select_members on public.analytics_document_country_views
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
  );

-- 4. Access lists of a link --------------------------------------------------------

drop policy if exists link_allowed_emails_select_members on public.link_allowed_emails;
create policy link_allowed_emails_select_members on public.link_allowed_emails
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists link_blocked_emails_select_members on public.link_blocked_emails;
create policy link_blocked_emails_select_members on public.link_blocked_emails
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists link_allowed_groups_select_members on public.link_allowed_groups;
create policy link_allowed_groups_select_members on public.link_allowed_groups
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists link_blocked_groups_select_members on public.link_blocked_groups;
create policy link_blocked_groups_select_members on public.link_blocked_groups
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists link_alc_allowed_emails_select_members on public.link_alc_allowed_emails;
create policy link_alc_allowed_emails_select_members on public.link_alc_allowed_emails
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists link_alc_allowed_groups_select_members on public.link_alc_allowed_groups;
create policy link_alc_allowed_groups_select_members on public.link_alc_allowed_groups
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists link_alc_allowed_folders_emails_select_members on public.link_alc_allowed_folders_emails;
create policy link_alc_allowed_folders_emails_select_members on public.link_alc_allowed_folders_emails
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists link_alc_allowed_folders_groups_select_members on public.link_alc_allowed_folders_groups;
create policy link_alc_allowed_folders_groups_select_members on public.link_alc_allowed_folders_groups
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists link_alc_allowed_documents_emails_select_members on public.link_alc_allowed_documents_emails;
create policy link_alc_allowed_documents_emails_select_members on public.link_alc_allowed_documents_emails
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

drop policy if exists link_alc_allowed_documents_groups_select_members on public.link_alc_allowed_documents_groups;
create policy link_alc_allowed_documents_groups_select_members on public.link_alc_allowed_documents_groups
  for select to authenticated
  using (
    workspace_id in (select public.whole_access_workspace_ids())
    or (workspace_id, link_id) in (select workspace_id, id from public.accessible_link_ids())
  );

-- User groups and link presets.

drop policy if exists workspace_user_groups_select_members on public.workspace_user_groups;
create policy workspace_user_groups_select_members on public.workspace_user_groups
  for select to authenticated
  using (
    workspace_id in (select public.link_editor_workspace_ids())
  );

drop policy if exists workspace_user_group_emails_select_members on public.workspace_user_group_emails;
create policy workspace_user_group_emails_select_members on public.workspace_user_group_emails
  for select to authenticated
  using (
    workspace_id in (select public.link_editor_workspace_ids())
  );

drop policy if exists link_presets_select_members on public.link_presets;
create policy link_presets_select_members on public.link_presets
  for select to authenticated
  using (
    workspace_id in (select public.link_editor_workspace_ids())
  );

drop policy if exists link_preset_allowed_emails_select_members on public.link_preset_allowed_emails;
create policy link_preset_allowed_emails_select_members on public.link_preset_allowed_emails
  for select to authenticated
  using (
    workspace_id in (select public.link_editor_workspace_ids())
  );

drop policy if exists link_preset_blocked_emails_select_members on public.link_preset_blocked_emails;
create policy link_preset_blocked_emails_select_members on public.link_preset_blocked_emails
  for select to authenticated
  using (
    workspace_id in (select public.link_editor_workspace_ids())
  );

drop policy if exists link_preset_allowed_groups_select_members on public.link_preset_allowed_groups;
create policy link_preset_allowed_groups_select_members on public.link_preset_allowed_groups
  for select to authenticated
  using (
    workspace_id in (select public.link_editor_workspace_ids())
  );

drop policy if exists link_preset_blocked_groups_select_members on public.link_preset_blocked_groups;
create policy link_preset_blocked_groups_select_members on public.link_preset_blocked_groups
  for select to authenticated
  using (
    workspace_id in (select public.link_editor_workspace_ids())
  );

-- 5. Analytics functions -------------------------------------------------------------
--
-- They run past row-level security, so each applies the rule itself. Their
-- answers keep their shape: a member with access to some rooms gets those
-- rooms' numbers, and the dashboard adds up what the member may open.

create or replace function public.get_document_link_metrics_v2(
  p_workspace_id uuid,
  p_document_id uuid,
  p_link_ids uuid[],
  p_content_paths text[] default null,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  link_id uuid,
  total_views bigint,
  unique_viewers bigint,
  total_downloads bigint,
  total_revisits bigint,
  total_time_ms bigint,
  total_page_views bigint,
  last_seen_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  ),
  requested_links as (
    select unnest(p_link_ids) as link_id
  ),
  filtered_resources as (
    select r.*
    from public.analytics_v2_resources_daily r, bounds b
    where r.workspace_id = p_workspace_id
      and r.document_id = p_document_id
      and r.link_id = any(p_link_ids)
      and (p_content_paths is null or r.content_path = any(p_content_paths))
      and r.day between b.from_day and b.to_day
  ),
  totals as (
    select
      link_id,
      sum(total_views) as total_views,
      sum(total_downloads) as total_downloads,
      sum(total_time_ms) as total_time_ms,
      sum(total_page_views) as total_page_views,
      max(last_seen_at) as last_seen_at
    from filtered_resources
    group by link_id
  ),
  unique_counts as (
    select
      link_id,
      count(distinct viewer_key) as unique_viewers
    from public.analytics_v2_resource_viewers_daily v, bounds b
    where v.workspace_id = p_workspace_id
      and v.document_id = p_document_id
      and v.link_id = any(p_link_ids)
      and (p_content_paths is null or v.content_path = any(p_content_paths))
      and v.day between b.from_day and b.to_day
      and v.view_count > 0
    group by link_id
  )
  select
    l.link_id,
    coalesce(t.total_views, 0) as total_views,
    coalesce(u.unique_viewers, 0) as unique_viewers,
    coalesce(t.total_downloads, 0) as total_downloads,
    greatest(coalesce(t.total_views, 0) - coalesce(u.unique_viewers, 0), 0) as total_revisits,
    coalesce(t.total_time_ms, 0) as total_time_ms,
    coalesce(t.total_page_views, 0) as total_page_views,
    t.last_seen_at
  from requested_links l
  left join totals t on t.link_id = l.link_id
  left join unique_counts u on u.link_id = l.link_id
  where (
    select public.can_access_whole_workspace(p_workspace_id)
      or public.can_access_document(p_workspace_id, p_document_id)
  );
$$;

create or replace function public.get_document_page_attention_v2(
  p_workspace_id uuid,
  p_document_id uuid,
  p_link_ids uuid[],
  p_content_paths text[] default null,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  page_number integer,
  total_time_ms bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  )
  select
    p.page_number,
    sum(p.total_time_ms) as total_time_ms
  from public.analytics_v2_document_pages_daily p, bounds b
  where p.workspace_id = p_workspace_id
    and p.document_id = p_document_id
    and p.link_id = any(p_link_ids)
    and (p_content_paths is null or p.content_path = any(p_content_paths))
    and p.day between b.from_day and b.to_day
    and (
      select public.can_access_whole_workspace(p_workspace_id)
        or public.can_access_document(p_workspace_id, p_document_id)
    )
  group by p.page_number
  order by p.page_number asc;
$$;

create or replace function public.get_document_viewer_insights_v2(
  p_workspace_id uuid,
  p_document_id uuid,
  p_link_ids uuid[],
  p_content_paths text[] default null,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  viewer_key text,
  viewer_email text,
  document_id uuid,
  link_id uuid,
  content_path text,
  view_count bigint,
  download_count bigint,
  total_time_ms bigint,
  last_seen_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  )
  select
    v.viewer_key,
    v.viewer_email,
    v.document_id,
    v.link_id,
    v.content_path,
    sum(v.view_count) as view_count,
    sum(v.download_count) as download_count,
    sum(v.total_time_ms) as total_time_ms,
    max(v.last_seen_at) as last_seen_at
  from public.analytics_v2_resource_viewers_daily v, bounds b
  where v.workspace_id = p_workspace_id
    and v.document_id = p_document_id
    and v.link_id = any(p_link_ids)
    and (p_content_paths is null or v.content_path = any(p_content_paths))
    and v.day between b.from_day and b.to_day
    and v.viewer_email is not null
    and char_length(v.viewer_email) > 0
    and (
      select public.can_access_whole_workspace(p_workspace_id)
        or public.can_access_document(p_workspace_id, p_document_id)
    )
  group by v.viewer_key, v.viewer_email, v.document_id, v.link_id, v.content_path
  order by max(v.last_seen_at) desc;
$$;

create or replace function public.get_document_viewer_pages_v2(
  p_workspace_id uuid,
  p_document_id uuid,
  p_link_ids uuid[],
  p_content_paths text[] default null,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  viewer_key text,
  document_id uuid,
  page_number integer,
  total_time_ms bigint,
  last_seen_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  )
  select
    p.viewer_key,
    p.document_id,
    p.page_number,
    sum(p.total_time_ms) as total_time_ms,
    max(p.last_seen_at) as last_seen_at
  from public.analytics_v2_viewer_pages_daily p, bounds b
  where p.workspace_id = p_workspace_id
    and p.document_id = p_document_id
    and p.link_id = any(p_link_ids)
    and (p_content_paths is null or p.content_path = any(p_content_paths))
    and p.day between b.from_day and b.to_day
    and p.viewer_email is not null
    and char_length(p.viewer_email) > 0
    and (
      select public.can_access_whole_workspace(p_workspace_id)
        or public.can_access_document(p_workspace_id, p_document_id)
    )
  group by p.viewer_key, p.document_id, p.page_number
  order by p.page_number asc;
$$;

create or replace function public.get_documents_metrics_v2(
  p_workspace_id uuid,
  p_document_ids uuid[],
  p_link_id uuid default null,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  document_id uuid,
  total_views bigint,
  unique_viewers bigint,
  total_downloads bigint,
  total_revisits bigint,
  total_time_ms bigint,
  last_seen_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  ),
  requested_docs as (
    select unnest(p_document_ids) as document_id
  ),
  totals as (
    select
      document_id,
      sum(total_views) as total_views,
      sum(total_downloads) as total_downloads,
      sum(total_time_ms) as total_time_ms,
      max(last_seen_at) as last_seen_at
    from public.analytics_v2_resources_daily r, bounds b
    where r.workspace_id = p_workspace_id
      and r.resource_type = 'document'::public.resource_type
      and r.document_id = any(p_document_ids)
      and (p_link_id is null or r.link_id = p_link_id)
      and r.day between b.from_day and b.to_day
    group by document_id
  ),
  unique_counts as (
    select
      document_id,
      count(distinct viewer_key) as unique_viewers
    from public.analytics_v2_resource_viewers_daily v, bounds b
    where v.workspace_id = p_workspace_id
      and v.resource_type = 'document'::public.resource_type
      and v.document_id = any(p_document_ids)
      and (p_link_id is null or v.link_id = p_link_id)
      and v.day between b.from_day and b.to_day
      and v.view_count > 0
    group by document_id
  )
  select
    d.document_id,
    coalesce(t.total_views, 0) as total_views,
    coalesce(u.unique_viewers, 0) as unique_viewers,
    coalesce(t.total_downloads, 0) as total_downloads,
    greatest(coalesce(t.total_views, 0) - coalesce(u.unique_viewers, 0), 0) as total_revisits,
    coalesce(t.total_time_ms, 0) as total_time_ms,
    t.last_seen_at
  from requested_docs d
  left join totals t on t.document_id = d.document_id
  left join unique_counts u on u.document_id = d.document_id
  where (
    (select public.can_access_whole_workspace(p_workspace_id))
    or d.document_id in (select id from public.accessible_document_ids(p_workspace_id))
  );
$$;

create or replace function public.get_documents_page_attention_v2(
  p_workspace_id uuid,
  p_document_ids uuid[],
  p_link_id uuid default null,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  document_id uuid,
  page_number integer,
  total_time_ms bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  )
  select
    p.document_id,
    p.page_number,
    sum(p.total_time_ms) as total_time_ms
  from public.analytics_v2_document_pages_daily p, bounds b
  where p.workspace_id = p_workspace_id
    and p.document_id = any(p_document_ids)
    and (p_link_id is null or p.link_id = p_link_id)
    and p.day between b.from_day and b.to_day
    and (
      (select public.can_access_whole_workspace(p_workspace_id))
      or p.document_id in (select id from public.accessible_document_ids(p_workspace_id))
    )
  group by p.document_id, p.page_number
  order by p.document_id, p.page_number;
$$;

create or replace function public.get_documents_viewer_insights_v2(
  p_workspace_id uuid,
  p_document_ids uuid[],
  p_link_id uuid default null,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  viewer_key text,
  viewer_email text,
  document_id uuid,
  link_id uuid,
  content_path text,
  view_count bigint,
  download_count bigint,
  total_time_ms bigint,
  last_seen_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  )
  select
    v.viewer_key,
    v.viewer_email,
    v.document_id,
    v.link_id,
    v.content_path,
    sum(v.view_count) as view_count,
    sum(v.download_count) as download_count,
    sum(v.total_time_ms) as total_time_ms,
    max(v.last_seen_at) as last_seen_at
  from public.analytics_v2_resource_viewers_daily v, bounds b
  where v.workspace_id = p_workspace_id
    and v.resource_type = 'document'::public.resource_type
    and v.document_id = any(p_document_ids)
    and (p_link_id is null or v.link_id = p_link_id)
    and v.day between b.from_day and b.to_day
    and v.viewer_email is not null
    and char_length(v.viewer_email) > 0
    and (
      (select public.can_access_whole_workspace(p_workspace_id))
      or v.document_id in (select id from public.accessible_document_ids(p_workspace_id))
    )
  group by v.viewer_key, v.viewer_email, v.document_id, v.link_id, v.content_path
  order by max(v.last_seen_at) desc;
$$;

create or replace function public.get_documents_viewer_pages_v2(
  p_workspace_id uuid,
  p_document_ids uuid[],
  p_link_id uuid default null,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  viewer_key text,
  document_id uuid,
  page_number integer,
  total_time_ms bigint,
  last_seen_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  )
  select
    p.viewer_key,
    p.document_id,
    p.page_number,
    sum(p.total_time_ms) as total_time_ms,
    max(p.last_seen_at) as last_seen_at
  from public.analytics_v2_viewer_pages_daily p, bounds b
  where p.workspace_id = p_workspace_id
    and p.document_id = any(p_document_ids)
    and (p_link_id is null or p.link_id = p_link_id)
    and p.day between b.from_day and b.to_day
    and p.viewer_email is not null
    and char_length(p.viewer_email) > 0
    and (
      (select public.can_access_whole_workspace(p_workspace_id))
      or p.document_id in (select id from public.accessible_document_ids(p_workspace_id))
    )
  group by p.viewer_key, p.document_id, p.page_number
  order by p.document_id, p.page_number;
$$;

create or replace function public.get_data_room_metrics_v2(
  p_workspace_id uuid,
  p_data_room_ids uuid[],
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  data_room_id uuid,
  total_views bigint,
  unique_views bigint,
  total_time_ms bigint,
  total_downloads bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  ),
  room_links as (
    select l.data_room_id, l.id as link_id
    from public.links l
    where l.workspace_id = p_workspace_id
      and l.data_room_id = any(p_data_room_ids)
  ),
  totals as (
    select
      rl.data_room_id,
      sum(r.total_views) as total_views,
      sum(r.total_downloads) as total_downloads,
      sum(r.total_time_ms) as total_time_ms
    from room_links rl
    join public.analytics_v2_resources_daily r
      on r.workspace_id = p_workspace_id
     and r.resource_type = 'document'::public.resource_type
     and r.link_id = rl.link_id
    join bounds b on true
    where r.day between b.from_day and b.to_day
    group by rl.data_room_id
  ),
  unique_room_viewers as (
    select distinct
      rl.data_room_id,
      v.viewer_key
    from room_links rl
    join public.analytics_v2_resource_viewers_daily v
      on v.workspace_id = p_workspace_id
     and v.resource_type = 'document'::public.resource_type
     and v.link_id = rl.link_id
    join bounds b on true
    where v.day between b.from_day and b.to_day
      and v.view_count > 0
  ),
  unique_totals as (
    select data_room_id, count(*) as unique_views
    from unique_room_viewers
    group by data_room_id
  ),
  requested_rooms as (
    select unnest(p_data_room_ids) as data_room_id
  )
  select
    rr.data_room_id,
    coalesce(t.total_views, 0) as total_views,
    coalesce(u.unique_views, 0) as unique_views,
    coalesce(t.total_time_ms, 0) as total_time_ms,
    coalesce(t.total_downloads, 0) as total_downloads
  from requested_rooms rr
  left join totals t on t.data_room_id = rr.data_room_id
  left join unique_totals u on u.data_room_id = rr.data_room_id
  where (
    (select public.can_access_whole_workspace(p_workspace_id))
    or rr.data_room_id in (select id from public.accessible_data_room_ids(p_workspace_id))
  );
$$;

create or replace function public.get_resource_link_metrics_v2(
  p_workspace_id uuid,
  p_resource_type resource_type,
  p_resource_id uuid,
  p_link_ids uuid[],
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  link_id uuid,
  total_views bigint,
  unique_viewers bigint,
  total_downloads bigint,
  total_revisits bigint,
  total_time_ms bigint,
  total_page_views bigint,
  last_seen_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  ),
  requested_links as (
    select unnest(p_link_ids) as link_id
  ),
  filtered_resources as (
    select r.*
    from public.analytics_v2_resources_daily r, bounds b
    where r.workspace_id = p_workspace_id
      and r.resource_type = p_resource_type
      and r.resource_id = p_resource_id
      and r.link_id = any(p_link_ids)
      and r.day between b.from_day and b.to_day
  ),
  totals as (
    select
      link_id,
      sum(total_views) as total_views,
      sum(total_downloads) as total_downloads,
      sum(total_time_ms) as total_time_ms,
      sum(total_page_views) as total_page_views,
      max(last_seen_at) as last_seen_at
    from filtered_resources
    group by link_id
  ),
  unique_counts as (
    select
      link_id,
      count(distinct viewer_key) as unique_viewers
    from public.analytics_v2_resource_viewers_daily v, bounds b
    where v.workspace_id = p_workspace_id
      and v.resource_type = p_resource_type
      and v.resource_id = p_resource_id
      and v.link_id = any(p_link_ids)
      and v.day between b.from_day and b.to_day
      and v.view_count > 0
    group by link_id
  )
  select
    l.link_id,
    coalesce(t.total_views, 0) as total_views,
    coalesce(u.unique_viewers, 0) as unique_viewers,
    coalesce(t.total_downloads, 0) as total_downloads,
    greatest(coalesce(t.total_views, 0) - coalesce(u.unique_viewers, 0), 0) as total_revisits,
    coalesce(t.total_time_ms, 0) as total_time_ms,
    coalesce(t.total_page_views, 0) as total_page_views,
    t.last_seen_at
  from requested_links l
  left join totals t on t.link_id = l.link_id
  left join unique_counts u on u.link_id = l.link_id
  where (
    select public.can_access_whole_workspace(p_workspace_id)
      or case p_resource_type
        when 'document' then public.can_access_document(p_workspace_id, p_resource_id)
        when 'data_room' then
          p_resource_id in (select id from public.accessible_data_room_ids(p_workspace_id))
        else false
      end
  );
$$;

create or replace function public.get_link_country_views_v2(
  p_workspace_id uuid,
  p_link_ids uuid[],
  p_content_paths text[] default null,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  country_code text,
  total_views bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  )
  select
    c.country_code,
    sum(c.total_views) as total_views
  from public.analytics_v2_link_country_daily c, bounds b
  where c.workspace_id = p_workspace_id
    and c.link_id = any(p_link_ids)
    and (p_content_paths is null or c.content_path = any(p_content_paths))
    and c.day between b.from_day and b.to_day
    and (
      (select public.can_access_whole_workspace(p_workspace_id))
      or c.link_id in (select id from public.accessible_link_ids(p_workspace_id))
    )
  group by c.country_code
  order by sum(c.total_views) desc;
$$;

create or replace function public.get_link_country_views(
  p_workspace_id uuid,
  p_link_ids uuid[]
)
returns table (
  country_code text,
  total_views bigint
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if array_length(p_link_ids, 1) is null or array_length(p_link_ids, 1) = 0 then
    return;
  end if;

  return query
    select
      lav.country_code,
      sum(lav.total_views)::bigint as total_views
    from public.analytics_link_country_views lav
    where lav.workspace_id = p_workspace_id
      and lav.link_id = any(p_link_ids)
      and (
        (select public.can_access_whole_workspace(p_workspace_id))
        or lav.link_id in (select id from public.accessible_link_ids(p_workspace_id))
      )
    group by lav.country_code
    order by total_views desc
    limit 20;
end;
$$;

create or replace function public.get_workspace_kpis_v2(
  p_workspace_id uuid,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  total_views bigint,
  unique_viewers bigint,
  total_downloads bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  ),
  totals as (
    select
      sum(r.total_views) as total_views,
      sum(r.total_downloads) as total_downloads
    from public.analytics_v2_resources_daily r, bounds b
    where r.workspace_id = p_workspace_id
      and r.resource_type = 'document'::public.resource_type
      and (
        (select public.can_access_whole_workspace(p_workspace_id))
        or r.resource_id in (select id from public.accessible_document_ids(p_workspace_id))
        or r.link_id in (select id from public.accessible_link_ids(p_workspace_id))
      )
      and r.day between b.from_day and b.to_day
  ),
  uniques as (
    select count(distinct v.viewer_key) as unique_viewers
    from public.analytics_v2_resource_viewers_daily v, bounds b
    where v.workspace_id = p_workspace_id
      and v.resource_type = 'document'::public.resource_type
      and (
        (select public.can_access_whole_workspace(p_workspace_id))
        or v.resource_id in (select id from public.accessible_document_ids(p_workspace_id))
        or v.link_id in (select id from public.accessible_link_ids(p_workspace_id))
      )
      and v.day between b.from_day and b.to_day
      and v.view_count > 0
  )
  select
    coalesce(t.total_views, 0) as total_views,
    coalesce(u.unique_viewers, 0) as unique_viewers,
    coalesce(t.total_downloads, 0) as total_downloads
  from totals t cross join uniques u
  where public.is_workspace_member(p_workspace_id);
$$;

create or replace function public.get_workspace_most_active_documents_v2(
  p_workspace_id uuid,
  p_limit integer default 5,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  document_id uuid,
  total_views bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  )
  select
    r.resource_id as document_id,
    sum(r.total_views) as total_views
  from public.analytics_v2_resources_daily r, bounds b
  where r.workspace_id = p_workspace_id
    and r.resource_type = 'document'::public.resource_type
    and r.day between b.from_day and b.to_day
    and (
      (select public.can_access_whole_workspace(p_workspace_id))
      or r.resource_id in (select id from public.accessible_document_ids(p_workspace_id))
    )
  group by r.resource_id
  order by sum(r.total_views) desc
  limit greatest(coalesce(p_limit, 5), 1);
$$;

create or replace function public.get_workspace_top_countries_v2(
  p_workspace_id uuid,
  p_limit integer default 5,
  p_from_ts timestamptz default null,
  p_to_ts timestamptz default null
)
returns table (
  country_code text,
  total_views bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      coalesce((p_from_ts at time zone 'utc')::date, date '1970-01-01') as from_day,
      coalesce((p_to_ts at time zone 'utc')::date, current_date) as to_day
  )
  select
    c.country_code,
    sum(c.total_views) as total_views
  from public.analytics_v2_document_country_daily c, bounds b
  where c.workspace_id = p_workspace_id
    and c.day between b.from_day and b.to_day
    and (
      (select public.can_access_whole_workspace(p_workspace_id))
      or c.document_id in (select id from public.accessible_document_ids(p_workspace_id))
    )
  group by c.country_code
  order by sum(c.total_views) desc
  limit greatest(coalesce(p_limit, 5), 1);
$$;

-- 6. What a row may name --------------------------------------------------------------
--
-- A link names a document, a data room, or both, and possibly a folder and a
-- watermark. The person may edit every target it names, and all of it belongs
-- to the link's workspace. (The NDA template is checked by its own trigger.)

drop policy if exists links_insert_editor on public.links;
create policy links_insert_editor on public.links
  for insert to authenticated
  with check (
    public.workspace_has_entitlement(workspace_id)
    and (document_id is not null or data_room_id is not null)
    and (document_id is null or public.can_edit_document(workspace_id, document_id))
    and (data_room_id is null or public.can_edit_workspace_data_room(workspace_id, data_room_id))
    and (
      folder_id is null
      or exists (
        select 1
        from public.folders folder
        where folder.id = links.folder_id
          and folder.workspace_id = links.workspace_id
          and case
            when folder.data_room_id is null
              then public.can_edit_workspace_documents(folder.workspace_id)
            else public.can_edit_data_room(folder.workspace_id, folder.data_room_id)
          end
      )
    )
    and (
      watermark_id is null
      or exists (
        select 1
        from public.watermarks watermark
        where watermark.id = links.watermark_id
          and watermark.workspace_id = links.workspace_id
      )
    )
  );

-- Who may change a link stays as it was; the changed link is checked like a
-- new one.
drop policy if exists links_update_editor on public.links;
create policy links_update_editor on public.links
  for update to authenticated
  using (
    public.workspace_has_entitlement(workspace_id)
    and (
      (data_room_id is not null and public.can_edit_data_room(workspace_id, data_room_id))
      or (document_id is not null and public.can_edit_document(workspace_id, document_id))
    )
  )
  with check (
    public.workspace_has_entitlement(workspace_id)
    and (document_id is not null or data_room_id is not null)
    and (document_id is null or public.can_edit_document(workspace_id, document_id))
    and (data_room_id is null or public.can_edit_workspace_data_room(workspace_id, data_room_id))
    and (
      folder_id is null
      or exists (
        select 1
        from public.folders folder
        where folder.id = links.folder_id
          and folder.workspace_id = links.workspace_id
          and case
            when folder.data_room_id is null
              then public.can_edit_workspace_documents(folder.workspace_id)
            else public.can_edit_data_room(folder.workspace_id, folder.data_room_id)
          end
      )
    )
    and (
      watermark_id is null
      or exists (
        select 1
        from public.watermarks watermark
        where watermark.id = links.watermark_id
          and watermark.workspace_id = links.workspace_id
      )
    )
  );

-- A document or folder in a room is in the room's workspace.
alter policy documents_cud_editor on public.documents
  with check (
    public.workspace_has_entitlement(workspace_id)
    and (
      (data_room_id is null and public.can_edit_workspace_documents(workspace_id))
      or (
        data_room_id is not null
        and public.can_edit_workspace_data_room(workspace_id, data_room_id)
      )
    )
  );

alter policy folders_cud_editor on public.folders
  with check (
    public.workspace_has_entitlement(workspace_id)
    and (
      (data_room_id is null and public.can_edit_workspace_documents(workspace_id))
      or (
        data_room_id is not null
        and public.can_edit_workspace_data_room(workspace_id, data_room_id)
      )
    )
  );

-- A room's file list names files the person may edit, in the room's workspace.
alter policy dr_docs_cud_editor on public.data_room_documents
  with check (
    exists (
      select 1
      from public.data_rooms room
      where room.id = data_room_documents.data_room_id
        and room.workspace_id = data_room_documents.workspace_id
        and public.can_edit_data_room(room.workspace_id, room.id)
        and public.can_edit_document(room.workspace_id, data_room_documents.document_id)
    )
  );

-- An access list belongs to the workspace of its link.
do $$
declare
  v_table text;
begin
  foreach v_table in array array[
    'link_allowed_emails',
    'link_blocked_emails',
    'link_allowed_groups',
    'link_blocked_groups',
    'link_alc_allowed_emails',
    'link_alc_allowed_groups',
    'link_alc_allowed_folders_emails',
    'link_alc_allowed_folders_groups',
    'link_alc_allowed_documents_emails',
    'link_alc_allowed_documents_groups'
  ]
  loop
    execute format(
      'alter policy %1$I on public.%2$I
        with check (
          public.has_workspace_role(workspace_id, array[''owner'', ''editor''])
          and exists (
            select 1
            from public.links link
            where link.id = %2$I.link_id
              and link.workspace_id = %2$I.workspace_id
          )
        )',
      v_table || '_write_editors',
      v_table
    );
  end loop;
end;
$$;

-- A question belongs to the workspace of its link.
alter policy qas_insert_public_via_link on public.qas
  with check (
    link_id is not null
    and exists (
      select 1
      from public.links link
      where link.id = qas.link_id
        and link.document_id = qas.resource_id
        and link.workspace_id = qas.workspace_id
    )
  );

-- 7. The public page ------------------------------------------------------------------

create or replace function public.resolve_public_link(document_id uuid, link_id uuid, email text, password text, accept_nda boolean)
returns table(can_download boolean, apply_watermark boolean, dynamic_watermark_variables boolean, dynamic_watermark_email boolean, dynamic_watermark_ip boolean, dynamic_watermark_datetime boolean, watermark_id uuid, email_verification boolean, screenshot_protection boolean, expires_at timestamp with time zone, show_qas boolean, curated_qas jsonb, show_feedback boolean, email_notify boolean, comments_enabled boolean, doc_id uuid, title text, file_type text, num_pages integer, storage_path text, converted_storage_path text, conversion_status text, workspace_name text)
language plpgsql
security definer
set search_path = public
as $$
declare
  l links%rowtype;
  d documents%rowtype;
  ws_name text;
begin
  select * into l from public.links where id = link_id;
  if not found or l.document_id is distinct from document_id then
    raise exception 'NOT_FOUND';
  end if;

  if l.revoked_at is not null then
    raise exception 'REVOKED';
  end if;
  if l.expires_at is not null and l.expires_at < now() then
    raise exception 'EXPIRED';
  end if;

  select * into d from public.documents where id = document_id;
  if d is null then
    raise exception 'DOCUMENT_NOT_FOUND';
  end if;
  -- The document belongs to the link's workspace and, when the link also names
  -- a room, to that room.
  if d.workspace_id is distinct from l.workspace_id
    or (l.data_room_id is not null and d.data_room_id is distinct from l.data_room_id) then
    raise exception 'NOT_FOUND';
  end if;
  select name into ws_name from public.workspaces where id = d.workspace_id;

  can_download := l.can_download;
  apply_watermark := l.apply_watermark;
  dynamic_watermark_email := coalesce(l.dynamic_watermark_email, false);
  dynamic_watermark_ip := coalesce(l.dynamic_watermark_ip, false);
  dynamic_watermark_datetime := coalesce(l.dynamic_watermark_datetime, false);
  dynamic_watermark_variables :=
    dynamic_watermark_email or dynamic_watermark_ip or dynamic_watermark_datetime;
  watermark_id := l.watermark_id;
  email_verification := l.email_verification;
  screenshot_protection := l.screenshot_protection;
  expires_at := l.expires_at;
  show_qas := l.show_qas;
  curated_qas := l.curated_qas;
  show_feedback := l.show_feedback;
  email_notify := l.email_notify;
  comments_enabled := coalesce(l.comments_enabled, false);
  doc_id := l.document_id;
  title := d.title;
  file_type := d.file_type;
  num_pages := d.num_pages;
  storage_path := d.storage_path;
  converted_storage_path := d.converted_storage_path;
  conversion_status := d.conversion_status;
  workspace_name := ws_name;
  return next;
end;
$$;
