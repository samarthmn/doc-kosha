-- Review round 1 (F2, ruling R24; G5).
-- A visit ends once its alert is claimed: the viewer's next event after that
-- starts a new visit of the same session, with its own alert job, and the
-- reading after the alert counts in the new visit. A visit whose alert was
-- finished without one (held by a limit, or notifications off) ends the same
-- way once it has been quiet for the quiet period.
-- Whether a visit's alert may go out is decided in one place,
-- claim_link_visit_alert, one claim at a time per link, so two visits of the
-- same viewer can never both be alerted within the hour.
-- Only the server (service_role) can run either function.

alter table public.link_visits
  add column visit_number integer not null default 1
    constraint link_visits_visit_number_check check (visit_number >= 1),
  add column alert_claimed_at timestamptz;

comment on column public.link_visits.visit_number is
  'The visit''s number within its session: 1, then 2 and up for returns after an alert.';
comment on column public.link_visits.alert_claimed_at is
  'When the server took this visit''s alert (claim_link_visit_alert); alert_sent_at follows once emailed.';

-- Alerts sent before claims existed count as claimed when they were sent.
update public.link_visits
set alert_claimed_at = alert_sent_at
where alert_sent_at is not null
  and alert_claimed_at is null;

alter table public.link_visits
  drop constraint link_visits_link_session_key;
alter table public.link_visits
  add constraint link_visits_link_session_visit_key
    unique (link_id, session_id, visit_number);

comment on table public.link_visits is
  'One row per visit to a public link (link + session + visit number). Server-only; feeds view alerts.';

create index link_visits_link_claimed_idx
  on public.link_visits (link_id, alert_claimed_at desc)
  where alert_claimed_at is not null;
create index link_visits_viewer_claimed_idx
  on public.link_visits (link_id, viewer_key_hash, alert_claimed_at desc)
  where alert_claimed_at is not null;

-- Records one event of a visit and returns the visit id. The event joins the
-- session's latest visit unless that visit has ended:
-- - its alert was claimed (or sent) at or before the event, or
-- - its alert job finished as sent or skipped and the event comes at least
--   one quiet period (p_alert_due_at - p_at) after the visit was last seen.
-- An event that starts a visit (the session's first, or one after the latest
-- visit ended) on a link with email notifications on queues that visit's
-- alert, due at p_alert_due_at. Its dedupe key is
-- 'view-alert:<link>:<session>' for a session's first visit and
-- 'view-alert:<link>:<session>:<visit number>' after that. Events that join a
-- visit only move last_seen_at, add reading time and list the file opened
-- (each file once, at most 50).
create or replace function public.record_link_visit_activity(
  p_workspace_id uuid,
  p_link_id uuid,
  p_resource_type public.resource_type,
  p_session_id text,
  p_viewer_key_hash text,
  p_duration_ms bigint,
  p_at timestamptz,
  p_alert_due_at timestamptz,
  p_viewer_email text default null,
  p_document_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_link_workspace_id uuid;
  v_link_resource_type text;
  v_email_notify boolean;
  v_collects_email boolean;
  v_at timestamptz := coalesce(p_at, now());
  v_due_at timestamptz;
  v_quiet interval;
  v_duration_ms bigint := greatest(coalesce(p_duration_ms, 0), 0);
  v_viewer_email text;
  v_latest public.link_visits%rowtype;
  v_has_latest boolean;
  v_latest_alerted_at timestamptz;
  v_latest_ended boolean := false;
  v_visit_number integer;
  v_visit_id uuid;
begin
  select
    l.workspace_id,
    case
      when l.data_room_id is not null then 'data_room'
      when l.document_id is not null then 'document'
    end,
    l.email_notify,
    l.collect_email_for_analytics
  into v_link_workspace_id, v_link_resource_type, v_email_notify, v_collects_email
  from public.links l
  where l.id = p_link_id;

  if not found then
    raise exception 'link_visit_link_not_found' using errcode = 'P0002';
  end if;

  if v_link_workspace_id is distinct from p_workspace_id then
    raise exception 'link_visit_workspace_mismatch' using errcode = 'P0001';
  end if;

  if v_link_resource_type is null
    or p_resource_type is null
    or p_resource_type::text <> v_link_resource_type then
    raise exception 'link_visit_resource_type_mismatch' using errcode = '22023';
  end if;

  v_viewer_email := case
    when coalesce(v_collects_email, false) then nullif(btrim(p_viewer_email), '')
    else null
  end;

  v_due_at := coalesce(p_alert_due_at, v_at + interval '2 minutes');
  v_quiet := greatest(v_due_at - v_at, interval '0');

  -- One event of a session at a time, so two events never both start the
  -- session's next visit.
  perform pg_advisory_xact_lock(
    hashtextextended('link_visit:' || p_link_id::text || ':' || p_session_id, 0)
  );

  -- The row lock waits for a claim in progress on this visit, so an event
  -- never joins a visit whose alert was just taken.
  select v.*
  into v_latest
  from public.link_visits v
  where v.link_id = p_link_id
    and v.session_id = p_session_id
  order by v.visit_number desc
  limit 1
  for update;
  v_has_latest := found;

  if v_has_latest then
    v_latest_alerted_at := coalesce(v_latest.alert_claimed_at, v_latest.alert_sent_at);
    v_latest_ended :=
      (v_latest_alerted_at is not null and v_at >= v_latest_alerted_at)
      or (
        v_at - v_latest.last_seen_at >= v_quiet
        and exists (
          select 1
          from public.lifecycle_email_jobs j
          where j.dedupe_key = 'view-alert:' || p_link_id::text || ':' || p_session_id
              || case
                when v_latest.visit_number > 1 then ':' || v_latest.visit_number::text
                else ''
              end
            and j.status in ('sent', 'skipped')
        )
      );
  end if;

  if v_has_latest and not v_latest_ended then
    update public.link_visits v
    set
      last_seen_at = greatest(v.last_seen_at, v_at),
      reading_ms = v.reading_ms + v_duration_ms,
      viewer_email = coalesce(v.viewer_email, v_viewer_email),
      files_opened = case
        when p_document_id is null
          or p_document_id = any(v.files_opened)
          or cardinality(v.files_opened) >= 50
          then v.files_opened
        else array_append(v.files_opened, p_document_id)
      end
    where v.id = v_latest.id
    returning v.id into v_visit_id;

    return v_visit_id;
  end if;

  v_visit_number := case when v_has_latest then v_latest.visit_number + 1 else 1 end;

  insert into public.link_visits (
    workspace_id,
    link_id,
    resource_type,
    session_id,
    visit_number,
    viewer_key_hash,
    viewer_email,
    started_at,
    last_seen_at,
    reading_ms,
    files_opened
  )
  values (
    p_workspace_id,
    p_link_id,
    p_resource_type,
    p_session_id,
    v_visit_number,
    p_viewer_key_hash,
    v_viewer_email,
    v_at,
    v_at,
    v_duration_ms,
    case when p_document_id is null then '{}'::uuid[] else array[p_document_id] end
  )
  returning id into v_visit_id;

  if coalesce(v_email_notify, false) then
    perform public.enqueue_lifecycle_email_job(
      'view-alert',
      p_workspace_id,
      null,
      v_due_at,
      'view-alert:' || p_link_id::text || ':' || p_session_id
        || case when v_visit_number > 1 then ':' || v_visit_number::text else '' end,
      jsonb_build_object('visitId', v_visit_id)
    );
  end if;

  return v_visit_id;
end;
$$;

revoke all on function public.record_link_visit_activity(
  uuid, uuid, public.resource_type, text, text, bigint, timestamptz, timestamptz, text, uuid
) from public, anon, authenticated;
grant execute on function public.record_link_visit_activity(
  uuid, uuid, public.resource_type, text, text, bigint, timestamptz, timestamptz, text, uuid
) to service_role;

-- Takes a visit's alert for sending, at p_at, and returns what was decided:
-- - 'claimed': the alert may go out now (also when this visit already holds
--   the claim, so a retry can finish sending);
-- - 'active': the visit was seen after p_last_seen_at (compared in whole
--   milliseconds), so it is still going;
-- - 'viewer_limit': another visit of the same viewer on this link was alerted
--   less than an hour before p_at;
-- - 'link_hour_limit' / 'link_day_limit': the link already had 50 alerts in
--   the hour, or 200 in the 24 hours, up to p_at;
-- - 'missing': the visit is gone.
-- An alert counts from when it was claimed or sent. Claims on one link run one
-- at a time, so only one of two visits of the same viewer can win the hour.
create function public.claim_link_visit_alert(
  p_visit_id uuid,
  p_at timestamptz,
  p_last_seen_at timestamptz
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_at timestamptz := coalesce(p_at, now());
  v_link_id uuid;
  v_visit public.link_visits%rowtype;
begin
  select v.link_id
  into v_link_id
  from public.link_visits v
  where v.id = p_visit_id;

  if not found then
    return 'missing';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('link_visit_alert:' || v_link_id::text, 0)
  );

  select v.*
  into v_visit
  from public.link_visits v
  where v.id = p_visit_id
  for update;

  if not found then
    return 'missing';
  end if;

  if v_visit.alert_claimed_at is not null or v_visit.alert_sent_at is not null then
    return 'claimed';
  end if;

  if p_last_seen_at is not null
    and date_trunc('milliseconds', v_visit.last_seen_at)
      > date_trunc('milliseconds', p_last_seen_at) then
    return 'active';
  end if;

  if exists (
    select 1
    from public.link_visits v
    where v.link_id = v_visit.link_id
      and v.viewer_key_hash = v_visit.viewer_key_hash
      and v.id <> v_visit.id
      and (
        v.alert_claimed_at > v_at - interval '1 hour'
        or v.alert_sent_at > v_at - interval '1 hour'
      )
  ) then
    return 'viewer_limit';
  end if;

  if (
    select count(*)
    from public.link_visits v
    where v.link_id = v_visit.link_id
      and (
        v.alert_claimed_at >= v_at - interval '1 hour'
        or v.alert_sent_at >= v_at - interval '1 hour'
      )
  ) >= 50 then
    return 'link_hour_limit';
  end if;

  if (
    select count(*)
    from public.link_visits v
    where v.link_id = v_visit.link_id
      and (
        v.alert_claimed_at >= v_at - interval '24 hours'
        or v.alert_sent_at >= v_at - interval '24 hours'
      )
  ) >= 200 then
    return 'link_day_limit';
  end if;

  update public.link_visits v
  set alert_claimed_at = v_at
  where v.id = v_visit.id;

  return 'claimed';
end;
$$;

comment on function public.claim_link_visit_alert(uuid, timestamptz, timestamptz) is
  'Server-only. Atomically decides whether a visit''s view alert may be sent and claims it.';

revoke all on function public.claim_link_visit_alert(uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_link_visit_alert(uuid, timestamptz, timestamptz)
  to service_role;
