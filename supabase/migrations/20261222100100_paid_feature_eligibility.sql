-- Pre-AI, item 5: paid-only features.
-- Some paid features are for paying subscriptions only: a trial does not
-- include them. plan_features.requires_paid_subscription marks them. When the
-- flag is set, workspace_has_feature also requires the workspace's
-- subscription to be 'active' and inside its current period (no trial, no
-- past_due, no expired subscription). Every row that exists before this
-- migration keeps the flag false, so audit_export and every other existing
-- feature answers exactly as before (an unexpired trial still has
-- audit_export).
-- The new keys rest_api, mcp_access and ai_processing belong to Essential,
-- Plus and Max and are paid-only. This mirrors src/modules/billing/features.ts;
-- change both together.
-- Additive only: one new column with a default, new rows and the same
-- function signature, owner and grants.

alter table public.plan_features
  add column if not exists requires_paid_subscription boolean not null default false;

comment on column public.plan_features.requires_paid_subscription is
  'True: only an active subscription inside its current period includes the feature; a trial does not. Mirrors requiresPaidSubscription in src/modules/billing/features.ts.';

insert into public.plan_features (plan_id, feature, requires_paid_subscription)
values
  ('essential', 'rest_api', true),
  ('plus', 'rest_api', true),
  ('max', 'rest_api', true),
  ('essential', 'mcp_access', true),
  ('plus', 'mcp_access', true),
  ('max', 'mcp_access', true),
  ('essential', 'ai_processing', true),
  ('plus', 'ai_processing', true),
  ('max', 'ai_processing', true)
on conflict (plan_id, feature) do update
  set requires_paid_subscription = excluded.requires_paid_subscription;

-- Positional parameters, as in 20261218100000_plan_features.sql: in a SQL
-- function a column named like a parameter wins. With the flag false the
-- answer is the previous one: the effective plan (active subscription inside
-- its period, or an unexpired trial) lists the feature.
create or replace function public.workspace_has_feature(ws uuid, feature text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when $1 is null or $2 is null then false
    else coalesce(
      (
        select true
        from public.plan_features as pf
        where pf.feature = $2
          and pf.plan_id = public.workspace_effective_plan_id($1)
          and (
            not pf.requires_paid_subscription
            or exists (
              select 1
              from public.workspace_subscriptions as s
              where s.workspace_id = $1
                and s.plan_id = pf.plan_id
                and s.status = 'active'
                and (s.current_period_ends_at is null or s.current_period_ends_at > now())
            )
          )
        limit 1
      ),
      false
    )
  end;
$$;

comment on function public.workspace_has_feature(uuid, text) is
  'True only when the workspace''s effective plan (active subscription or unexpired trial) includes the paid feature; for a feature with requires_paid_subscription, only an active subscription inside its current period counts (no trial). Unknown feature, no valid subscription or null input: false. Service role only.';

alter function public.workspace_has_feature(uuid, text) owner to postgres;
revoke execute on function public.workspace_has_feature(uuid, text) from public, anon, authenticated;
grant execute on function public.workspace_has_feature(uuid, text) to service_role;
