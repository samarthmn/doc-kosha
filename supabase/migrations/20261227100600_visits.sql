-- Visits by day, and the viewers of a room.
--
-- 1) get_data_room_metrics_v2 counts a room's viewers from the room's own
--    rows. Every view of a file in a room also records a view of the room
--    (PublicDocumentViewerClient). An anonymous viewer has one id for each
--    file but only one for the room, so counting the file rows made one person
--    who opened four files four viewers. Now a viewer with a known email
--    counts once, whatever links they used, and a viewer without one counts
--    once for each link and browser. Somebody who opened the room but no file
--    is a viewer of the room too. The signature, the access rule and the other
--    three numbers stay as they were, so an app released earlier keeps working.
-- 2) get_visits_by_day: day (UTC), visitor, file, views, downloads, time and
--    time on each page, for visitors with a stored email.
-- 3) get_visits_summary: how many visitors that list leaves out, and the days
--    on which anything was recorded.
--
-- Bots never reach these tables and each reported time was clamped before it
-- was stored, so the new functions add up the same rows as the analytics
-- screens and need no filter of their own.
--
-- 2 and 3 check no rights: only the service role may call them, after the
-- service has checked the caller (src/modules/advanced-analytics/server/visits.ts).
-- They run with the caller's own rights (security invoker).
--
-- Additive: no stored data changes.

-- 1. The viewers of a room ----------------------------------------------------------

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
  -- The room's own rows, not its files': there a viewer keeps one key.
  unique_totals as (
    select
      rl.data_room_id,
      count(distinct v.viewer_key) as unique_views
    from room_links rl
    join public.analytics_v2_resource_viewers_daily v
      on v.workspace_id = p_workspace_id
     and v.resource_type = 'data_room'::public.resource_type
     and v.resource_id = rl.data_room_id
     and v.link_id = rl.link_id
    join bounds b on true
    where v.day between b.from_day and b.to_day
      and v.view_count > 0
    group by rl.data_room_id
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

-- 2. Visits by day ------------------------------------------------------------------
--
-- The scope is a room (p_data_room_id: the files in it now, through any link,
-- every version, as the room's analytics screen counts) or one file
-- (p_document_id through p_link_ids, and p_content_paths for one version;
-- null counts every version). A file without p_link_ids gives nothing.
--
-- Pages follow (day, email, file): p_after_* is the last row already read. The
-- email is ordered by its bytes, so the order is the same on every database.

create or replace function public.get_visits_by_day(
  p_workspace_id uuid,
  p_document_id uuid,
  p_data_room_id uuid,
  p_link_ids uuid[],
  p_content_paths text[],
  p_from_day date,
  p_to_day date,
  p_after_day date default null,
  p_after_email text default null,
  p_after_document_id uuid default null,
  p_limit integer default 500
)
returns table (
  visit_day date,
  viewer_email text,
  document_id uuid,
  view_count bigint,
  download_count bigint,
  total_time_ms bigint,
  -- [{ "pageNumber", "views", "timeMs" }], ascending
  pages jsonb
)
language sql
stable
security invoker
set search_path = ''
as $$
  with visits as (
    select
      v.day as visit_day,
      lower(btrim(v.viewer_email)) collate "C" as email,
      v.document_id as file_id,
      sum(v.view_count)::bigint as views,
      sum(v.download_count)::bigint as downloads,
      sum(v.total_time_ms)::bigint as time_ms
    from public.analytics_v2_resource_viewers_daily v
    where v.workspace_id = p_workspace_id
      and v.resource_type = 'document'::public.resource_type
      and v.document_id is not null
      and v.document_id = any(array(
        select document.id
        from public.documents document
        where document.workspace_id = p_workspace_id
          and (
            document.data_room_id = p_data_room_id
            or (p_data_room_id is null and document.id = p_document_id)
          )
      ))
      and (p_data_room_id is not null or v.link_id = any(p_link_ids))
      and (p_content_paths is null or v.content_path = any(p_content_paths))
      and v.day between greatest(p_from_day, p_after_day) and p_to_day
      and btrim(v.viewer_email) <> ''
    group by v.day, lower(btrim(v.viewer_email)) collate "C", v.document_id
  ),
  wanted as (
    select visits.*
    from visits
    where p_after_day is null
      or (visits.visit_day, visits.email, visits.file_id)
        > (p_after_day, p_after_email, p_after_document_id)
    order by visits.visit_day, visits.email, visits.file_id
    limit greatest(1, least(coalesce(p_limit, 500), 1000))
  )
  select
    wanted.visit_day,
    wanted.email,
    wanted.file_id,
    wanted.views,
    wanted.downloads,
    wanted.time_ms,
    coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'pageNumber', page.page_number,
            'views', page.views,
            'timeMs', page.time_ms
          )
          order by page.page_number
        )
        from (
          select
            p.page_number,
            sum(p.view_count)::bigint as views,
            sum(p.total_time_ms)::bigint as time_ms
          from public.analytics_v2_viewer_pages_daily p
          where p.workspace_id = p_workspace_id
            and p.document_id = wanted.file_id
            and p.day = wanted.visit_day
            and lower(btrim(p.viewer_email)) = wanted.email
            and (p_data_room_id is not null or p.link_id = any(p_link_ids))
            and (p_content_paths is null or p.content_path = any(p_content_paths))
          group by p.page_number
        ) page
      ),
      '[]'::jsonb
    )
  from wanted
  order by wanted.visit_day, wanted.email, wanted.file_id;
$$;

comment on function public.get_visits_by_day(
  uuid, uuid, uuid, uuid[], text[], date, date, date, text, uuid, integer
) is
  'Visits by UTC day, visitor email and file, with the time on each page. Service role only; the caller is checked before.';

-- 3. Who is not in that list, and the days with data ----------------------------------
--
-- p_emails_shown is false when the analytics screen shows no emails for this
-- scope; then everybody counts as hidden. In a room the hidden visitors come
-- from the room's own rows, once for each link and browser. The file rows only
-- set a floor: reading on past midnight adds time to a file, and no new view of
-- the room, so somebody can be in the files' rows of a day alone.

create or replace function public.get_visits_summary(
  p_workspace_id uuid,
  p_document_id uuid,
  p_data_room_id uuid,
  p_link_ids uuid[],
  p_content_paths text[],
  p_emails_shown boolean,
  p_from_day date,
  p_to_day date
)
returns table (
  hidden_visitors bigint,
  recorded_days date[]
)
language sql
stable
security invoker
set search_path = ''
as $$
  with viewer_rows as materialized (
    select
      false as of_room,
      v.document_id as file_id,
      v.day,
      v.viewer_key,
      coalesce(p_emails_shown, false) and btrim(coalesce(v.viewer_email, '')) <> '' as shown
    from public.analytics_v2_resource_viewers_daily v
    where v.workspace_id = p_workspace_id
      and v.resource_type = 'document'::public.resource_type
      and v.document_id is not null
      and v.document_id = any(array(
        select document.id
        from public.documents document
        where document.workspace_id = p_workspace_id
          and (
            document.data_room_id = p_data_room_id
            or (p_data_room_id is null and document.id = p_document_id)
          )
      ))
      and (p_data_room_id is not null or v.link_id = any(p_link_ids))
      and (p_content_paths is null or v.content_path = any(p_content_paths))
      and v.day between p_from_day and p_to_day
    union all
    select
      true,
      null::uuid,
      v.day,
      v.viewer_key,
      coalesce(p_emails_shown, false) and btrim(coalesce(v.viewer_email, '')) <> ''
    from public.analytics_v2_resource_viewers_daily v
    where v.workspace_id = p_workspace_id
      and v.resource_type = 'data_room'::public.resource_type
      and v.resource_id = p_data_room_id
      and v.day between p_from_day and p_to_day
  ),
  hidden_by_file as (
    select count(distinct viewer_rows.viewer_key) as visitors
    from viewer_rows
    where not viewer_rows.of_room
      and not viewer_rows.shown
    group by viewer_rows.file_id
  )
  select
    greatest(
      (
        select count(distinct viewer_rows.viewer_key)
        from viewer_rows
        where viewer_rows.of_room
          and not viewer_rows.shown
      ),
      (select coalesce(max(hidden_by_file.visitors), 0) from hidden_by_file)
    )::bigint,
    array(
      select distinct viewer_rows.day
      from viewer_rows
      order by viewer_rows.day
    );
$$;

comment on function public.get_visits_summary(
  uuid, uuid, uuid, uuid[], text[], boolean, date, date
) is
  'Visitors that get_visits_by_day leaves out, and the UTC days with recorded activity. Service role only; the caller is checked before.';

revoke execute on function
  public.get_visits_by_day(uuid, uuid, uuid, uuid[], text[], date, date, date, text, uuid, integer),
  public.get_visits_summary(uuid, uuid, uuid, uuid[], text[], boolean, date, date)
from public, anon, authenticated;

grant execute on function
  public.get_visits_by_day(uuid, uuid, uuid, uuid[], text[], date, date, date, text, uuid, integer),
  public.get_visits_summary(uuid, uuid, uuid, uuid[], text[], boolean, date, date)
to service_role;
