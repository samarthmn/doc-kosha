-- Background jobs (Sprint 3, task 10).
--
-- Adds two tables and the functions that move a job through its life:
--   queued -> running -> succeeded
--                     -> queued   (one step done, progress saved, more to do)
--                     -> failed   (attempt failed, retry waits for run_after)
--                     -> dead     (retries used up, or a persistent failure)
--
-- Only the service role touches these tables: row-level security is on with
-- no policies, and every function is executable by service_role only.
-- Every write after a claim checks the claim's lease token, so a worker whose
-- lease was taken over cannot write.
-- Rows store an error code only, never a raw error message.
-- Additive only: nothing existing is changed.

-- ---------------------------------------------------------------------------
-- Clock. One row holding an offset added to now(). It stays 0 except on
-- staging, where an operator may move job time forward to test retries and
-- expiry (POST /api/internal/jobs/control refuses every other deployment).
-- ---------------------------------------------------------------------------

create table public.background_job_clock (
  id boolean primary key default true check (id),
  offset_ms bigint not null default 0 check (offset_ms >= 0),
  updated_at timestamptz not null default now()
);

insert into public.background_job_clock (id, offset_ms)
values (true, 0)
on conflict (id) do nothing;

alter table public.background_job_clock enable row level security;

revoke all on table public.background_job_clock from public, anon, authenticated;
grant select, insert, update, delete on table public.background_job_clock to service_role;

-- ---------------------------------------------------------------------------
-- Jobs.
-- attempts counts claims since the job last made progress: a claim adds one,
-- a saved step resets it to 0. A job goes dead when an attempt fails and
-- attempts has reached max_attempts.
-- ---------------------------------------------------------------------------

create table public.background_jobs (
  id uuid primary key default gen_random_uuid(),
  type text not null
    check (type ~ '^[a-z0-9][a-z0-9._-]{0,99}$'),
  workspace_id uuid references public.workspaces (id) on delete cascade,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'succeeded', 'failed', 'dead')),
  payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(payload) = 'object' and octet_length(payload::text) <= 65536),
  progress jsonb,
  actor jsonb not null default '{"type": "unknown"}'::jsonb
    check (
      jsonb_typeof(actor) = 'object'
      and actor ->> 'type' in ('member', 'viewer', 'key', 'agent', 'system', 'unknown')
    ),
  idempotency_key text not null
    check (char_length(idempotency_key) between 1 and 512),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 5 check (max_attempts between 1 and 50),
  steps integer not null default 0 check (steps >= 0),
  run_after timestamptz not null default now(),
  lease_token uuid,
  lease_until timestamptz,
  -- A short machine code, never a message: see src/server/jobs/safeReasons.ts.
  last_error_code text
    check (last_error_code is null or last_error_code ~ '^[a-z0-9][a-z0-9_.]{0,63}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_run_at timestamptz,
  finished_at timestamptz,
  constraint background_jobs_type_idempotency_key_key unique (type, idempotency_key),
  constraint background_jobs_running_has_lease check (
    status <> 'running' or (lease_token is not null and lease_until is not null)
  )
);

create index background_jobs_due_idx
  on public.background_jobs (run_after, created_at)
  where status in ('queued', 'failed');

create index background_jobs_lease_idx
  on public.background_jobs (lease_until)
  where status = 'running';

create index background_jobs_dead_idx
  on public.background_jobs (finished_at desc, id desc)
  where status = 'dead';

create index background_jobs_workspace_idx
  on public.background_jobs (workspace_id);

alter table public.background_jobs enable row level security;

revoke all on table public.background_jobs from public, anon, authenticated;
grant select, insert, update, delete on table public.background_jobs to service_role;

-- ---------------------------------------------------------------------------
-- Clock functions.
-- ---------------------------------------------------------------------------

create or replace function public.background_jobs_now()
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select now() + make_interval(
    secs => coalesce(
      (select c.offset_ms from public.background_job_clock as c where c.id),
      0
    ) / 1000.0
  );
$$;

-- p_now null resets the clock to real time. A simulated date can only lie in
-- the future, so leases and retry times never move backwards.
create or replace function public.set_background_job_clock(p_now timestamptz)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_offset_ms bigint := 0;
begin
  if p_now is not null then
    if p_now <= now() then
      raise exception 'simulated date must be in the future'
        using errcode = '22023';
    end if;
    v_offset_ms := floor(extract(epoch from (p_now - now())) * 1000)::bigint;
  end if;

  insert into public.background_job_clock as c (id, offset_ms, updated_at)
  values (true, v_offset_ms, now())
  on conflict (id) do update
    set offset_ms = excluded.offset_ms,
        updated_at = excluded.updated_at;

  return jsonb_build_object(
    'now', public.background_jobs_now(),
    'offsetMs', v_offset_ms
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Enqueue. Idempotent on (type, idempotency_key): a second call returns the
-- existing job. With p_restart_finished, a job that already succeeded or died
-- starts again from nothing under the same key (one row per key, so replays
-- never duplicate work). A key used by another workspace is refused.
-- ---------------------------------------------------------------------------

create or replace function public.enqueue_background_job(
  p_type text,
  p_workspace_id uuid,
  p_payload jsonb,
  p_actor jsonb,
  p_idempotency_key text,
  p_max_attempts integer default null,
  p_run_after timestamptz default null,
  p_restart_finished boolean default false
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := public.background_jobs_now();
  v_job public.background_jobs%rowtype;
  v_created boolean := false;
  v_restarted boolean := false;
begin
  insert into public.background_jobs (
    type,
    workspace_id,
    payload,
    actor,
    idempotency_key,
    max_attempts,
    run_after,
    created_at,
    updated_at
  )
  values (
    p_type,
    p_workspace_id,
    coalesce(p_payload, '{}'::jsonb),
    coalesce(p_actor, '{"type": "unknown"}'::jsonb),
    p_idempotency_key,
    coalesce(p_max_attempts, 5),
    greatest(coalesce(p_run_after, v_now), v_now),
    v_now,
    v_now
  )
  on conflict (type, idempotency_key) do nothing
  returning * into v_job;

  if found then
    v_created := true;
  else
    select *
    into v_job
    from public.background_jobs as j
    where j.type = p_type
      and j.idempotency_key = p_idempotency_key
    for update;

    if v_job.workspace_id is distinct from p_workspace_id then
      raise exception 'idempotency key belongs to another workspace'
        using errcode = '23505';
    end if;

    if coalesce(p_restart_finished, false)
      and v_job.status in ('succeeded', 'dead') then
      update public.background_jobs as j
      set status = 'queued',
          payload = coalesce(p_payload, '{}'::jsonb),
          actor = coalesce(p_actor, '{"type": "unknown"}'::jsonb),
          progress = null,
          attempts = 0,
          steps = 0,
          max_attempts = coalesce(p_max_attempts, j.max_attempts),
          run_after = greatest(coalesce(p_run_after, v_now), v_now),
          lease_token = null,
          lease_until = null,
          last_error_code = null,
          last_run_at = null,
          finished_at = null,
          updated_at = v_now
      where j.id = v_job.id
      returning * into v_job;
      v_restarted := true;
    end if;
  end if;

  return jsonb_build_object(
    'id', v_job.id,
    'status', v_job.status,
    'created', v_created,
    'restarted', v_restarted
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Claim one due job: a queued or failed job whose run_after has passed, or a
-- running job whose lease expired (its worker stopped). The claim sets a new
-- lease token and lease end and adds one attempt. Skips rows another worker
-- holds locked. p_job_id limits the claim to one job (operator "run now").
-- Returns the claimed row (without the token's history) or null.
-- ---------------------------------------------------------------------------

create or replace function public.claim_background_job(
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
  select *
  into v_job
  from public.background_jobs as j
  where (p_job_id is null or j.id = p_job_id)
    and (
      (j.status in ('queued', 'failed') and j.run_after <= v_now)
      or (j.status = 'running' and j.lease_until <= v_now)
    )
  order by j.run_after, j.created_at, j.id
  limit 1
  for update skip locked;

  if not found then
    return null;
  end if;

  update public.background_jobs as j
  set status = 'running',
      attempts = j.attempts + 1,
      lease_token = gen_random_uuid(),
      lease_until = v_now + v_lease,
      last_run_at = v_now,
      updated_at = v_now
  where j.id = v_job.id
  returning * into v_job;

  return to_jsonb(v_job);
end;
$$;

-- One step finished with more to do: save progress, reset attempts (the job
-- made progress), release the lease and make the job due again at once.
create or replace function public.save_background_job_progress(
  p_job_id uuid,
  p_lease_token uuid,
  p_progress jsonb
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := public.background_jobs_now();
begin
  update public.background_jobs as j
  set status = 'queued',
      progress = p_progress,
      steps = j.steps + 1,
      attempts = 0,
      run_after = v_now,
      lease_token = null,
      lease_until = null,
      last_error_code = null,
      updated_at = v_now
  where j.id = p_job_id
    and j.status = 'running'
    and j.lease_token = p_lease_token;

  return found;
end;
$$;

create or replace function public.finish_background_job(
  p_job_id uuid,
  p_lease_token uuid,
  p_progress jsonb default null
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := public.background_jobs_now();
begin
  update public.background_jobs as j
  set status = 'succeeded',
      progress = coalesce(p_progress, j.progress),
      steps = j.steps + 1,
      lease_token = null,
      lease_until = null,
      last_error_code = null,
      finished_at = v_now,
      updated_at = v_now
  where j.id = p_job_id
    and j.status = 'running'
    and j.lease_token = p_lease_token;

  return found;
end;
$$;

-- An attempt failed and may succeed later. Waits base * 2^(attempts - 1),
-- capped at p_max_ms, then the job is due again. When attempts has reached
-- max_attempts the job goes dead instead. Returns the new status, or null
-- when the lease token no longer matches.
create or replace function public.retry_background_job(
  p_job_id uuid,
  p_lease_token uuid,
  p_error_code text,
  p_base_ms integer,
  p_max_ms integer
)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := public.background_jobs_now();
  v_status text;
begin
  update public.background_jobs as j
  set status = case when j.attempts >= j.max_attempts then 'dead' else 'failed' end,
      last_error_code = p_error_code,
      run_after = case
        when j.attempts >= j.max_attempts then j.run_after
        else v_now + make_interval(
          secs => least(
            greatest(coalesce(p_max_ms, 0), 0)::double precision,
            greatest(coalesce(p_base_ms, 0), 0)::double precision
              * power(2::double precision, greatest(j.attempts - 1, 0))
          ) / 1000.0
        )
      end,
      lease_token = null,
      lease_until = null,
      finished_at = case when j.attempts >= j.max_attempts then v_now else null end,
      updated_at = v_now
  where j.id = p_job_id
    and j.status = 'running'
    and j.lease_token = p_lease_token
  returning j.status into v_status;

  return v_status;
end;
$$;

-- A persistent failure: no retry, the job goes dead at once.
create or replace function public.fail_background_job(
  p_job_id uuid,
  p_lease_token uuid,
  p_error_code text
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := public.background_jobs_now();
begin
  update public.background_jobs as j
  set status = 'dead',
      last_error_code = p_error_code,
      lease_token = null,
      lease_until = null,
      finished_at = v_now,
      updated_at = v_now
  where j.id = p_job_id
    and j.status = 'running'
    and j.lease_token = p_lease_token;

  return found;
end;
$$;

-- Operator "run now": a waiting job becomes due at the current job time.
create or replace function public.run_background_job_now(p_job_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := public.background_jobs_now();
begin
  update public.background_jobs as j
  set run_after = v_now,
      updated_at = v_now
  where j.id = p_job_id
    and j.status in ('queued', 'failed');

  return found;
end;
$$;

-- One job's state without its lease token or payload.
create or replace function public.get_background_job(p_job_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', j.id,
    'type', j.type,
    'workspace_id', j.workspace_id,
    'status', j.status,
    'progress', j.progress,
    'actor', j.actor,
    'attempts', j.attempts,
    'max_attempts', j.max_attempts,
    'steps', j.steps,
    'run_after', j.run_after,
    'last_error_code', j.last_error_code,
    'created_at', j.created_at,
    'updated_at', j.updated_at,
    'last_run_at', j.last_run_at,
    'finished_at', j.finished_at
  )
  from public.background_jobs as j
  where j.id = p_job_id;
$$;

-- The dead list, newest first. No payload, no actor, no lease token: only the
-- fields an operator needs to see what failed and how far it got.
create or replace function public.list_dead_background_jobs(
  p_limit integer default 100,
  p_type text default null
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', d.id,
        'type', d.type,
        'workspace_id', d.workspace_id,
        'attempts', d.attempts,
        'max_attempts', d.max_attempts,
        'steps', d.steps,
        'last_error_code', d.last_error_code,
        'progress', d.progress,
        'created_at', d.created_at,
        'last_run_at', d.last_run_at,
        'finished_at', d.finished_at
      )
      order by d.finished_at desc nulls last, d.id desc
    ),
    '[]'::jsonb
  )
  from (
    select j.*
    from public.background_jobs as j
    where j.status = 'dead'
      and (p_type is null or j.type = p_type)
    order by j.finished_at desc nulls last, j.id desc
    limit least(greatest(coalesce(p_limit, 100), 1), 500)
  ) as d;
$$;

-- ---------------------------------------------------------------------------
-- Execute lockdown: service role only.
-- ---------------------------------------------------------------------------

revoke execute on function
  public.background_jobs_now(),
  public.set_background_job_clock(timestamptz),
  public.enqueue_background_job(text, uuid, jsonb, jsonb, text, integer, timestamptz, boolean),
  public.claim_background_job(integer, uuid),
  public.save_background_job_progress(uuid, uuid, jsonb),
  public.finish_background_job(uuid, uuid, jsonb),
  public.retry_background_job(uuid, uuid, text, integer, integer),
  public.fail_background_job(uuid, uuid, text),
  public.run_background_job_now(uuid),
  public.get_background_job(uuid),
  public.list_dead_background_jobs(integer, text)
from public, anon, authenticated;

grant execute on function
  public.background_jobs_now(),
  public.set_background_job_clock(timestamptz),
  public.enqueue_background_job(text, uuid, jsonb, jsonb, text, integer, timestamptz, boolean),
  public.claim_background_job(integer, uuid),
  public.save_background_job_progress(uuid, uuid, jsonb),
  public.finish_background_job(uuid, uuid, jsonb),
  public.retry_background_job(uuid, uuid, text, integer, integer),
  public.fail_background_job(uuid, uuid, text),
  public.run_background_job_now(uuid),
  public.get_background_job(uuid),
  public.list_dead_background_jobs(integer, text)
to service_role;
