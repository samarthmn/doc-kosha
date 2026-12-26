-- The billing period of a paid subscription, and 7 days of grace.
-- An empty end date means "no end" and most rows are empty today, because
-- Stripe names the dates on the subscription item. Once the app stores them,
-- a renewal message that arrives late would lock out a paying customer at
-- that second. So an 'active' subscription counts as paid until 7 days after
-- its stored end. This migration changes that rule only and fills no date:
-- the app does that later, so the rule always stands before the dates do.
-- A trial, an overdue payment and an ended subscription answer as before.
-- Additive only: new columns, one new function, and three functions with the
-- same signature, owner and grants.

alter table public.workspace_subscriptions
  add column if not exists period_from_item boolean not null default false,
  add column if not exists paid_period_started_at timestamptz,
  add column if not exists paid_period_ends_at timestamptz,
  add column if not exists period_checked_at timestamptz;

comment on column public.workspace_subscriptions.period_from_item is
  'True: the app read the current period from the subscription item, where earlier versions of the app found no dates. Going back to an earlier version means emptying the dates of these rows first.';
comment on column public.workspace_subscriptions.paid_period_started_at is
  'With paid_period_ends_at: the last period whose invoice is known to be paid. The current period is paid when both dates match it.';
comment on column public.workspace_subscriptions.paid_period_ends_at is
  'See paid_period_started_at.';
comment on column public.workspace_subscriptions.period_checked_at is
  'When the app last asked the payment provider about the current period. It also keeps two requests from asking at once.';

-- The only place in SQL that knows the grace. It mirrors
-- PAID_PERIOD_GRACE_DAYS in src/modules/billing/entitlements.ts; change both
-- together. 168 hours and not 7 days, so a clock change never moves it.
-- Without "set search_path", so PostgreSQL can inline it into the row-level
-- security policies that call workspace_has_entitlement for each row.
create or replace function public.subscription_period_is_current(period_ends_at timestamptz)
returns boolean
language sql
stable
as $$
  select $1 is null or $1 > pg_catalog.now() - interval '168 hours';
$$;

comment on function public.subscription_period_is_current(timestamptz) is
  'Whether an active subscription with this stored period end still counts as paid: no end, or at most 7 days past it. Every check of the paid period in SQL uses it.';

alter function public.subscription_period_is_current(timestamptz) owner to postgres;
revoke execute on function public.subscription_period_is_current(timestamptz) from public;
-- workspace_has_entitlement runs with the caller's rights inside policies.
grant execute on function public.subscription_period_is_current(timestamptz)
  to anon, authenticated, service_role;

create or replace function public.workspace_has_entitlement(ws uuid)
returns boolean
language sql
stable
as $$
  select coalesce(
    (
      select
        (
          (s.status = 'active' and public.subscription_period_is_current(s.current_period_ends_at))
          or (s.status = 'trialing' and s.trial_ends_at is not null and s.trial_ends_at > now())
        )
      from public.workspace_subscriptions s
      where s.workspace_id = ws
    ),
    false
  );
$$;

create or replace function public.workspace_effective_plan_id(ws uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (
      select s.plan_id
      from public.workspace_subscriptions s
      where s.workspace_id = ws
        and (
          (s.status = 'active' and public.subscription_period_is_current(s.current_period_ends_at))
          or (s.status = 'trialing' and s.trial_ends_at is not null and s.trial_ends_at > now())
        )
    ),
    'free'
  );
$$;

-- As in 20261222100100_paid_feature_eligibility.sql, with the shared rule.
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
                and public.subscription_period_is_current(s.current_period_ends_at)
            )
          )
        limit 1
      ),
      false
    )
  end;
$$;

comment on function public.workspace_has_feature(uuid, text) is
  'True only when the workspace''s effective plan (active subscription or unexpired trial) includes the paid feature; for a feature with requires_paid_subscription, only an active subscription inside its current period or the 7 days after it counts (no trial). Unknown feature, no valid subscription or null input: false. Service role only.';
