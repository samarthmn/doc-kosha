-- DK-11: view alerts are sent by the server, not by the viewer's browser.
-- The public events route records every non-bot event of a visit (a link and
-- the event's session id) here. The first event of a visit on a link with
-- email notifications on queues one 'view-alert' lifecycle email job; its
-- handler waits for the visit to go quiet before it emails anyone.
-- Only the server (service_role) can read or write visits.

create table public.link_visits (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  link_id uuid not null references public.links(id) on delete cascade,
  resource_type public.resource_type not null
    check (resource_type in ('document', 'data_room')),
  session_id text not null check (char_length(session_id) between 1 and 128),
  -- sha256 hex of the analytics viewer key (the normalized email when the
  -- link collects it, otherwise the anonymous viewer id). Never an address.
  viewer_key_hash text not null check (viewer_key_hash ~ '^[a-f0-9]{64}$'),
  -- Stays null unless the link collects viewer emails.
  viewer_email text check (viewer_email is null or char_length(viewer_email) <= 320),
  started_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  reading_ms bigint not null default 0 check (reading_ms >= 0),
  files_opened uuid[] not null default '{}'::uuid[]
    check (cardinality(files_opened) <= 50),
  alert_sent_at timestamptz,
  constraint link_visits_link_session_key unique (link_id, session_id)
);

comment on table public.link_visits is
  'One row per visit to a public link (link + session). Server-only; feeds view alerts.';

create index link_visits_workspace_idx on public.link_visits (workspace_id);
create index link_visits_link_alerted_idx on public.link_visits (link_id, alert_sent_at desc)
  where alert_sent_at is not null;
create index link_visits_viewer_alerted_idx
  on public.link_visits (link_id, viewer_key_hash, alert_sent_at desc)
  where alert_sent_at is not null;

alter table public.link_visits enable row level security;
revoke all on public.link_visits from public, anon, authenticated;
grant select, insert, update, delete on public.link_visits to service_role;
create policy link_visits_service_role_all on public.link_visits
  for all to service_role using (true) with check (true);

-- Records one event of a visit and returns the visit id. The first event of a
-- visit on a link with email notifications on queues the visit's alert, due at
-- p_alert_due_at; later events only move last_seen_at, add reading time and
-- list the file opened (each file once, at most 50).
create function public.record_link_visit_activity(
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
  v_duration_ms bigint := greatest(coalesce(p_duration_ms, 0), 0);
  v_viewer_email text;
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

  insert into public.link_visits (
    workspace_id,
    link_id,
    resource_type,
    session_id,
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
    p_viewer_key_hash,
    v_viewer_email,
    v_at,
    v_at,
    v_duration_ms,
    case when p_document_id is null then '{}'::uuid[] else array[p_document_id] end
  )
  on conflict (link_id, session_id) do nothing
  returning id into v_visit_id;

  if v_visit_id is not null then
    if coalesce(v_email_notify, false) then
      perform public.enqueue_lifecycle_email_job(
        'view-alert',
        p_workspace_id,
        null,
        coalesce(p_alert_due_at, v_at + interval '2 minutes'),
        'view-alert:' || p_link_id::text || ':' || p_session_id,
        jsonb_build_object('visitId', v_visit_id)
      );
    end if;
    return v_visit_id;
  end if;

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
  where v.link_id = p_link_id
    and v.session_id = p_session_id
  returning v.id into v_visit_id;

  return v_visit_id;
end;
$$;

revoke all on function public.record_link_visit_activity(
  uuid, uuid, public.resource_type, text, text, bigint, timestamptz, timestamptz, text, uuid
) from public, anon, authenticated;
grant execute on function public.record_link_visit_activity(
  uuid, uuid, public.resource_type, text, text, bigint, timestamptz, timestamptz, text, uuid
) to service_role;
