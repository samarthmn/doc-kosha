-- Pre-AI, item 20: cancelling background jobs, a cleanup after a cancel and
-- a status read limited to one workspace.
--
-- Builds on 20261218100300_background_jobs.sql. A job's life becomes:
--   queued -> running -> succeeded
--                     -> queued     (one step done, progress saved)
--                     -> failed     (attempt failed, retry waits)
--                     -> dead       (retries used up, or a persistent failure)
--   queued | failed   -> cancelled  (cancelled while waiting: at once)
--   running           -> cancelled  (cancelled while running: when the step
--                                    in hand returns, before the next one)
--
-- A cancelled job saves no result: the step that sees the cancel keeps the
-- progress of the last step that continued, never a final result, and the
-- cleanup pass clears the progress once the handler's cleanup has run.
-- `cleanup_pending` marks a cancelled job whose cleanup has not run yet; the
-- job runner claims it under a lease (so a worker that stops mid-cleanup is
-- replaced) and clears the flag afterwards.
--
-- Additive: three new columns with defaults, a wider status check, new
-- functions, and two existing functions replaced with the same signature
-- (`enqueue_background_job` also restarts a cancelled job; `get_background_job`
-- also returns `cancel_requested_at`). Every function is executable by the
-- service role only. Replays cleanly: every statement can run again.

-- ---------------------------------------------------------------------------
-- Columns and checks.
-- ---------------------------------------------------------------------------

alter table public.background_jobs
  add column if not exists cancel_requested_at timestamptz;

alter table public.background_jobs
  add column if not exists cleanup_pending boolean not null default false;

alter table public.background_jobs
  add column if not exists cleanup_attempts integer not null default 0;

alter table public.background_jobs
  drop constraint if exists background_jobs_cleanup_attempts_check;

alter table public.background_jobs
  add constraint background_jobs_cleanup_attempts_check
  check (cleanup_attempts >= 0);

-- The status check of the first migration is the column's inline check,
-- which Postgres names background_jobs_status_check.
alter table public.background_jobs
  drop constraint if exists background_jobs_status_check;

alter table public.background_jobs
  add constraint background_jobs_status_check
  check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'dead'));

alter table public.background_jobs
  drop constraint if exists background_jobs_cleanup_only_when_cancelled;

alter table public.background_jobs
  add constraint background_jobs_cleanup_only_when_cancelled
  check (not cleanup_pending or status = 'cancelled');

create index if not exists background_jobs_cleanup_idx
  on public.background_jobs (finished_at, id)
  where status = 'cancelled' and cleanup_pending;

comment on column public.background_jobs.cancel_requested_at is
  'When a caller asked to cancel the job. A running job stops when its current step returns.';
comment on column public.background_jobs.cleanup_pending is
  'True for a cancelled job whose handler cleanup (onCancelled) has not run yet.';
comment on column public.background_jobs.cleanup_attempts is
  'How often the cleanup of a cancelled job was claimed.';

-- ---------------------------------------------------------------------------
-- Enqueue, replaced: as before, and a cancelled job whose cleanup has run
-- may start again under its key with p_restart_finished. A cancelled job
-- whose cleanup is still pending is returned as it is.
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
      and (
        v_job.status in ('succeeded', 'dead')
        or (v_job.status = 'cancelled' and not v_job.cleanup_pending)
      ) then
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
          cancel_requested_at = null,
          cleanup_pending = false,
          cleanup_attempts = 0,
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
-- Status reads.
-- ---------------------------------------------------------------------------

-- Replaced: the same fields as before plus cancel_requested_at.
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
    'cancel_requested_at', j.cancel_requested_at,
    'created_at', j.created_at,
    'updated_at', j.updated_at,
    'last_run_at', j.last_run_at,
    'finished_at', j.finished_at
  )
  from public.background_jobs as j
  where j.id = p_job_id;
$$;

-- One job of one workspace with its payload, for the access checks of a
-- caller's status read or cancel. Null for a job of another workspace, a
-- job without a workspace and a job that does not exist. No lease token.
create or replace function public.get_background_job_in_workspace(
  p_job_id uuid,
  p_workspace_id uuid
)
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
    'payload', j.payload,
    'progress', j.progress,
    'actor', j.actor,
    'attempts', j.attempts,
    'max_attempts', j.max_attempts,
    'steps', j.steps,
    'run_after', j.run_after,
    'last_error_code', j.last_error_code,
    'cancel_requested_at', j.cancel_requested_at,
    'created_at', j.created_at,
    'updated_at', j.updated_at,
    'last_run_at', j.last_run_at,
    'finished_at', j.finished_at
  )
  from public.background_jobs as j
  where j.id = p_job_id
    and p_workspace_id is not null
    and j.workspace_id = p_workspace_id;
$$;

-- ---------------------------------------------------------------------------
-- Cancel. A waiting job (queued or failed) is cancelled at once and its
-- cleanup becomes due. A running job gets cancel_requested_at; the runner
-- cancels it when the step in hand returns. A finished job is unchanged.
-- Returns the job as get_background_job shows it, or null when the job is
-- not in the workspace. The caller's rights are checked before the call.
-- ---------------------------------------------------------------------------

create or replace function public.request_background_job_cancel(
  p_job_id uuid,
  p_workspace_id uuid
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
begin
  if p_workspace_id is null then
    return null;
  end if;

  select *
  into v_job
  from public.background_jobs as j
  where j.id = p_job_id
    and j.workspace_id = p_workspace_id
  for update;

  if not found then
    return null;
  end if;

  if v_job.status in ('queued', 'failed') then
    update public.background_jobs as j
    set status = 'cancelled',
        cancel_requested_at = coalesce(j.cancel_requested_at, v_now),
        cleanup_pending = true,
        cleanup_attempts = 0,
        lease_token = null,
        lease_until = null,
        finished_at = v_now,
        updated_at = v_now
    where j.id = v_job.id;
  elsif v_job.status = 'running' and v_job.cancel_requested_at is null then
    update public.background_jobs as j
    set cancel_requested_at = v_now,
        updated_at = v_now
    where j.id = v_job.id;
  end if;

  return public.get_background_job(v_job.id);
end;
$$;

-- ---------------------------------------------------------------------------
-- Settling a step for the runner. Each write checks the claim's lease token.
-- ---------------------------------------------------------------------------

-- A step returned "continue" (p_done false) or "done" (p_done true). When a
-- cancel was asked for meanwhile the job is cancelled instead: a "continue"
-- keeps its progress for the cleanup, a "done" saves nothing (a cancelled job
-- delivers no result). Returns the new status (queued, succeeded or
-- cancelled), or null when the lease no longer matches.
create or replace function public.settle_background_job_step(
  p_job_id uuid,
  p_lease_token uuid,
  p_done boolean,
  p_progress jsonb
)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := public.background_jobs_now();
  v_job public.background_jobs%rowtype;
begin
  select *
  into v_job
  from public.background_jobs as j
  where j.id = p_job_id
    and j.status = 'running'
    and j.lease_token = p_lease_token
  for update;

  if not found then
    return null;
  end if;

  if v_job.cancel_requested_at is not null then
    update public.background_jobs as j
    set status = 'cancelled',
        progress = case
          when coalesce(p_done, false) then j.progress
          else p_progress
        end,
        steps = case when coalesce(p_done, false) then j.steps else j.steps + 1 end,
        cleanup_pending = true,
        cleanup_attempts = 0,
        lease_token = null,
        lease_until = null,
        finished_at = v_now,
        updated_at = v_now
    where j.id = v_job.id;
    return 'cancelled';
  end if;

  if coalesce(p_done, false) then
    update public.background_jobs as j
    set status = 'succeeded',
        progress = coalesce(p_progress, j.progress),
        steps = j.steps + 1,
        lease_token = null,
        lease_until = null,
        last_error_code = null,
        finished_at = v_now,
        updated_at = v_now
    where j.id = v_job.id;
    return 'succeeded';
  end if;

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
  where j.id = v_job.id;
  return 'queued';
end;
$$;

-- A claimed job whose cancel was asked for: cancelled under the lease, with
-- its saved progress kept for the cleanup. Used when a claim finds the flag
-- and before a failed attempt is recorded. False when no cancel was asked
-- for or the lease no longer matches.
create or replace function public.cancel_claimed_background_job(
  p_job_id uuid,
  p_lease_token uuid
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
  set status = 'cancelled',
      cleanup_pending = true,
      cleanup_attempts = 0,
      lease_token = null,
      lease_until = null,
      finished_at = v_now,
      updated_at = v_now
  where j.id = p_job_id
    and j.status = 'running'
    and j.lease_token = p_lease_token
    and j.cancel_requested_at is not null;

  return found;
end;
$$;

-- ---------------------------------------------------------------------------
-- Cleanup of cancelled jobs.
-- ---------------------------------------------------------------------------

-- Claims one cancelled job whose cleanup has not run, under a new lease.
-- A lease that ran out (the worker stopped) may be claimed again. Skips rows
-- another worker holds locked. p_job_id limits the claim to one job.
create or replace function public.claim_background_job_cleanup(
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
    and j.status = 'cancelled'
    and j.cleanup_pending
    and (j.lease_until is null or j.lease_until <= v_now)
  order by j.finished_at, j.id
  limit 1
  for update skip locked;

  if not found then
    return null;
  end if;

  update public.background_jobs as j
  set lease_token = gen_random_uuid(),
      lease_until = v_now + v_lease,
      cleanup_attempts = j.cleanup_attempts + 1,
      updated_at = v_now
  where j.id = v_job.id
  returning * into v_job;

  return to_jsonb(v_job);
end;
$$;

-- The cleanup ran (or was given up): the flag is cleared, the lease released
-- and the saved progress removed, so a cancelled job keeps no partial result.
create or replace function public.finish_background_job_cleanup(
  p_job_id uuid,
  p_lease_token uuid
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
  set cleanup_pending = false,
      progress = null,
      lease_token = null,
      lease_until = null,
      updated_at = v_now
  where j.id = p_job_id
    and j.status = 'cancelled'
    and j.cleanup_pending
    and j.lease_token = p_lease_token;

  return found;
end;
$$;

-- Removes the saved progress of a dead job, or of a cancelled job whose
-- cleanup has run, for handlers whose progress holds data that must not
-- outlive the job (for example a room inventory's file names).
create or replace function public.clear_background_job_progress(p_job_id uuid)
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
  set progress = null,
      updated_at = v_now
  where j.id = p_job_id
    and (
      j.status = 'dead'
      or (j.status = 'cancelled' and not j.cleanup_pending)
    )
    and j.progress is not null;

  return found;
end;
$$;

-- ---------------------------------------------------------------------------
-- Execute lockdown: service role only.
-- ---------------------------------------------------------------------------

revoke execute on function
  public.enqueue_background_job(text, uuid, jsonb, jsonb, text, integer, timestamptz, boolean),
  public.get_background_job(uuid),
  public.get_background_job_in_workspace(uuid, uuid),
  public.request_background_job_cancel(uuid, uuid),
  public.settle_background_job_step(uuid, uuid, boolean, jsonb),
  public.cancel_claimed_background_job(uuid, uuid),
  public.claim_background_job_cleanup(integer, uuid),
  public.finish_background_job_cleanup(uuid, uuid),
  public.clear_background_job_progress(uuid)
from public, anon, authenticated;

grant execute on function
  public.enqueue_background_job(text, uuid, jsonb, jsonb, text, integer, timestamptz, boolean),
  public.get_background_job(uuid),
  public.get_background_job_in_workspace(uuid, uuid),
  public.request_background_job_cancel(uuid, uuid),
  public.settle_background_job_step(uuid, uuid, boolean, jsonb),
  public.cancel_claimed_background_job(uuid, uuid),
  public.claim_background_job_cleanup(integer, uuid),
  public.finish_background_job_cleanup(uuid, uuid),
  public.clear_background_job_progress(uuid)
to service_role;
