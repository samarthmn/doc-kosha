-- Sprint 3, task 4: access by feature and effective plan.
-- plan_features lists which plan includes which paid feature. It mirrors the
-- TypeScript catalogue in src/modules/billing/features.ts; change both together.
-- workspace_has_feature(ws, feature) is the one SQL answer to "may this
-- workspace use this paid feature now". It is true only when the workspace's
-- effective plan (workspace_effective_plan_id: an active subscription, or an
-- unexpired trial, else 'free') lists the feature. An unknown feature, a
-- workspace with no valid subscription, or a null argument gives false.
-- Additive only: no existing check moves onto it.

create table public.plan_features (
  plan_id text not null
    check (plan_id = any (array['free'::text, 'essential'::text, 'plus'::text, 'max'::text])),
  feature text not null
    check (feature ~ '^[a-z][a-z0-9_]{0,62}$'),
  created_at timestamptz not null default now(),
  constraint plan_features_pkey primary key (plan_id, feature)
);

comment on table public.plan_features is
  'Paid features per plan. Mirrors src/modules/billing/features.ts. Signed-in users read it; only the service role writes it.';

create index plan_features_feature_idx on public.plan_features (feature);

alter table public.plan_features enable row level security;
revoke all on public.plan_features from public, anon, authenticated;
grant select on public.plan_features to authenticated;
grant select, insert, update, delete on public.plan_features to service_role;

create policy plan_features_select_authenticated on public.plan_features
  for select to authenticated using (true);
create policy plan_features_service_role_all on public.plan_features
  for all to service_role using (true) with check (true);

insert into public.plan_features (plan_id, feature)
values
  ('essential', 'audit_export'),
  ('plus', 'audit_export'),
  ('max', 'audit_export')
on conflict (plan_id, feature) do nothing;

-- Positional parameters: in a SQL function a column named like a parameter
-- wins, so plan_features.feature = feature would compare the column with itself.
create function public.workspace_has_feature(ws uuid, feature text)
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
        limit 1
      ),
      false
    )
  end;
$$;

comment on function public.workspace_has_feature(uuid, text) is
  'True only when the workspace''s effective plan (active subscription or unexpired trial) includes the paid feature. Unknown feature, no valid subscription or null input: false. Service role only.';

alter function public.workspace_has_feature(uuid, text) owner to postgres;
revoke execute on function public.workspace_has_feature(uuid, text) from public, anon, authenticated;
grant execute on function public.workspace_has_feature(uuid, text) to service_role;
