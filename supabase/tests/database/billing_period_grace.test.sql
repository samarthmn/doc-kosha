begin;

select no_plan();

-- An active plan counts as paid until 7 days after its stored period end, in
-- every check of the database. Trials, overdue and ended plans get no grace.
-- now() stands still inside a transaction, so the edge is exact.

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, email_change, email_change_token_new, recovery_token
)
values (
  '00000000-0000-0000-0000-000000000000', '8b000000-0000-4000-8000-000000000001',
  'authenticated', 'authenticated', 'grace-owner@example.test', '', now(),
  '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(), now(), '', '', '', ''
);

create temporary table cases (
  id uuid primary key, label text, status public.subscription_status, ends_at timestamptz, trial_ends_at timestamptz, paid boolean
) on commit drop;
insert into cases values
  ('8b000000-0000-4000-8000-0000000000a1', 'no stored end', 'active', null, null, true),
  ('8b000000-0000-4000-8000-0000000000a2', 'a second before the end', 'active', now() + interval '1 second', null, true),
  ('8b000000-0000-4000-8000-0000000000a3', 'two days late', 'active', now() - interval '2 days', null, true),
  ('8b000000-0000-4000-8000-0000000000a4', 'a second before 7 days', 'active', now() - interval '168 hours' + interval '1 second', null, true),
  ('8b000000-0000-4000-8000-0000000000a5', 'exactly 7 days', 'active', now() - interval '168 hours', null, false),
  ('8b000000-0000-4000-8000-0000000000a6', 'eight days', 'active', now() - interval '8 days', null, false),
  ('8b000000-0000-4000-8000-0000000000a7', 'overdue', 'past_due', now() + interval '5 days', null, false),
  ('8b000000-0000-4000-8000-0000000000a8', 'ended', 'canceled', now() - interval '1 day', null, false),
  ('8b000000-0000-4000-8000-0000000000a9', 'a trial a second over', 'trialing', null, now() - interval '1 second', false);

insert into public.workspaces (id, name, created_by)
select id, 'Grace ' || label, '8b000000-0000-4000-8000-000000000001' from cases;
delete from public.workspace_subscriptions where workspace_id in (select id from cases);
insert into public.workspace_subscriptions (workspace_id, plan_id, billing_interval, status, current_period_ends_at, trial_ends_at)
select id, 'essential', 'month', status, ends_at, trial_ends_at from cases;

select is(public.workspace_has_entitlement(id), paid, 'has_entitlement: ' || label) from cases order by id;
select is(public.workspace_effective_plan_id(id), case when paid then 'essential' else 'free' end, 'effective plan: ' || label) from cases order by id;
select is(public.workspace_has_feature(id, 'rest_api'), paid, 'paid feature: ' || label) from cases order by id;

select ok(public.subscription_period_is_current(null), 'no end is current');
select is(
  (select count(*)::int from information_schema.columns where table_schema = 'public' and table_name = 'workspace_subscriptions'
   and column_name in ('period_from_item', 'paid_period_started_at', 'paid_period_ends_at', 'period_checked_at')),
  4, 'the row can say where its dates come from and what is paid'
);

select * from finish();
rollback;
