// `pnpm seed:local`: writes the fixed seed users and workspaces to the local
// Supabase. It upserts by fixed ids, so a second run creates nothing.
//
// It reads the target from NEXT_PUBLIC_SUPABASE_URL and
// SUPABASE_SERVICE_ROLE_KEY when they are set in the shell, otherwise from
// `supabase status -o env` (the local stack). It never loads `.env*` files and
// refuses any host other than localhost or 127.0.0.1 unless the owner sets
// DOCKOSHA_SEED_ALLOW_REMOTE=1.
import { spawnSync } from "node:child_process";
import process from "node:process";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "../src/types/generated/supabase";
import {
  TEAMMATE_ACCESS,
  assertSeedTargetAllowed,
  emptySeedCounts,
  formatSeedReport,
  parseSupabaseStatusEnv,
  seedLocalData,
  type SeedMembership,
  type SeedOutcome,
  type SeedPerson,
  type SeedWorkspace,
} from "./seed-local-data";

type Admin = SupabaseClient<Database>;

type SeedTarget = {
  url: string;
  serviceRoleKey: string;
  mailpitUrl: string | undefined;
};

/** The onboarding answer that marks the workspace people as set up. */
const SEED_PRIMARY_USE_CASE = "secure_sharing";

const resolveTarget = (): SeedTarget => {
  const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  if (envUrl) {
    assertSeedTargetAllowed(envUrl, process.env);
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!serviceRoleKey) {
      throw new Error(
        "NEXT_PUBLIC_SUPABASE_URL is set but SUPABASE_SERVICE_ROLE_KEY is not.",
      );
    }
    return { url: envUrl, serviceRoleKey, mailpitUrl: undefined };
  }

  // `supabase status` only reports the local containers.
  const status = spawnSync("supabase", ["status", "-o", "env"], {
    encoding: "utf8",
  });
  if (status.error || status.status !== 0) {
    throw new Error(
      "Could not read the local Supabase stack. Start it with " +
        "`pnpm dev:backend:up` (or `pnpm supabase:up`) and run the seed again.",
    );
  }
  const parsed = parseSupabaseStatusEnv(status.stdout);
  if (!parsed.apiUrl || !parsed.serviceRoleKey) {
    throw new Error(
      "`supabase status -o env` did not report API_URL and SERVICE_ROLE_KEY.",
    );
  }
  assertSeedTargetAllowed(parsed.apiUrl, process.env);
  return {
    url: parsed.apiUrl,
    serviceRoleKey: parsed.serviceRoleKey,
    mailpitUrl: parsed.mailpitUrl,
  };
};

const failure = (what: string, error: { message: string }): Error =>
  new Error(`${what}: ${error.message}`);

const isUserNotFound = (error: { status?: number; code?: string }): boolean =>
  error.status === 404 || error.code === "user_not_found";

const ensureUser = async (
  admin: Admin,
  person: SeedPerson,
): Promise<SeedOutcome> => {
  const existing = await admin.auth.admin.getUserById(person.id);
  if (existing.error && !isUserNotFound(existing.error)) {
    throw failure(`Could not read seed user ${person.email}`, existing.error);
  }
  const user = existing.error ? null : existing.data.user;

  if (!user) {
    const { data: takenBy, error: lookupError } = await admin.rpc(
      "auth_user_id_by_email",
      { p_email: person.email },
    );
    if (lookupError) {
      throw failure(`Could not look up ${person.email}`, lookupError);
    }
    if (takenBy && takenBy !== person.id) {
      throw new Error(
        `${person.email} already belongs to another local user, so the seed ` +
          `cannot give it its fixed id. Delete that user in local Supabase ` +
          `Studio, or reset the local stack with \`pnpm dev:backend:reset\`, ` +
          `and run the seed again.`,
      );
    }
    const { error } = await admin.auth.admin.createUser({
      id: person.id,
      email: person.email,
      email_confirm: true,
      user_metadata: { full_name: person.fullName },
    });
    if (error) throw failure(`Could not create ${person.email}`, error);
    return "created";
  }

  const metadata: Record<string, unknown> = user.user_metadata ?? {};
  const matches =
    (user.email ?? "").toLowerCase() === person.email &&
    Boolean(user.email_confirmed_at) &&
    metadata.full_name === person.fullName;
  if (matches) return "unchanged";

  const { error } = await admin.auth.admin.updateUserById(person.id, {
    email: person.email,
    email_confirm: true,
    user_metadata: { full_name: person.fullName },
  });
  if (error) throw failure(`Could not update ${person.email}`, error);
  return "updated";
};

/** Returns whether the profile had to change. */
const ensureWorkspacePersonProfile = async (
  admin: Admin,
  person: SeedPerson,
): Promise<boolean> => {
  const { data, error } = await admin
    .from("profiles")
    .select("id, full_name, primary_use_case")
    .eq("id", person.id)
    .maybeSingle();
  if (error)
    throw failure(`Could not read the profile of ${person.email}`, error);

  const desired = {
    full_name: person.fullName,
    primary_use_case: SEED_PRIMARY_USE_CASE,
  };
  if (!data) {
    const { error: insertError } = await admin
      .from("profiles")
      .insert({ id: person.id, ...desired });
    if (insertError) {
      throw failure(
        `Could not add the profile of ${person.email}`,
        insertError,
      );
    }
    return true;
  }
  if (
    data.full_name === desired.full_name &&
    data.primary_use_case === desired.primary_use_case
  ) {
    return false;
  }
  const { error: updateError } = await admin
    .from("profiles")
    .update(desired)
    .eq("id", person.id);
  if (updateError) {
    throw failure(
      `Could not update the profile of ${person.email}`,
      updateError,
    );
  }
  return true;
};

const ensureWorkspace = async (
  admin: Admin,
  workspace: SeedWorkspace,
  ownerId: string,
): Promise<SeedOutcome> => {
  const { data, error } = await admin
    .from("workspaces")
    .select("id, name, created_by")
    .eq("id", workspace.id)
    .maybeSingle();
  if (error) throw failure(`Could not read ${workspace.name}`, error);

  if (!data) {
    // The database adds the owner's membership when the workspace is created.
    const { error: insertError } = await admin
      .from("workspaces")
      .insert({ id: workspace.id, name: workspace.name, created_by: ownerId });
    if (insertError) {
      throw failure(`Could not create ${workspace.name}`, insertError);
    }
    return "created";
  }
  if (data.name === workspace.name && data.created_by === ownerId) {
    return "unchanged";
  }
  const { error: updateError } = await admin
    .from("workspaces")
    .update({ name: workspace.name, created_by: ownerId })
    .eq("id", workspace.id);
  if (updateError) {
    throw failure(`Could not update ${workspace.name}`, updateError);
  }
  return "updated";
};

// Plans are set directly, as the test helpers do: a manual, active
// subscription that does not end, with no Stripe ids.
const ensureSubscription = async (
  admin: Admin,
  workspace: SeedWorkspace,
): Promise<SeedOutcome> => {
  const desired = {
    plan_id: workspace.planId,
    billing_interval: "month",
    provider: "manual",
    status: "active",
    current_period_ends_at: null,
    cancel_at_period_end: false,
    trial_started_at: null,
    trial_ends_at: null,
    provider_customer_id: null,
    provider_subscription_id: null,
  } as const;

  const { data, error } = await admin
    .from("workspace_subscriptions")
    .select(
      "plan_id, billing_interval, provider, status, current_period_ends_at, cancel_at_period_end, trial_started_at, trial_ends_at, provider_customer_id, provider_subscription_id",
    )
    .eq("workspace_id", workspace.id)
    .maybeSingle();
  if (error) {
    throw failure(`Could not read the plan of ${workspace.name}`, error);
  }

  if (!data) {
    const { error: insertError } = await admin
      .from("workspace_subscriptions")
      .insert({
        workspace_id: workspace.id,
        ...desired,
        current_period_started_at: new Date().toISOString(),
      });
    if (insertError) {
      throw failure(`Could not set the plan of ${workspace.name}`, insertError);
    }
    return "created";
  }

  const current: Record<string, unknown> = data;
  const same = Object.entries(desired).every(
    ([column, value]) => current[column] === value,
  );
  if (same) return "unchanged";
  const { error: updateError } = await admin
    .from("workspace_subscriptions")
    .update(desired)
    .eq("workspace_id", workspace.id);
  if (updateError) {
    throw failure(
      `Could not update the plan of ${workspace.name}`,
      updateError,
    );
  }
  return "updated";
};

const ensureMembership = async (
  admin: Admin,
  membership: SeedMembership,
  label: string,
  workspaceCreatedThisRun: boolean,
): Promise<SeedOutcome> => {
  const { data, error } = await admin
    .from("workspace_members")
    .select("documents_access, data_rooms_access_all")
    .eq("workspace_id", membership.workspaceId)
    .eq("user_id", membership.userId)
    .maybeSingle();
  if (error) throw failure(`Could not read ${label}`, error);

  if (membership.role === "owner") {
    if (data) return workspaceCreatedThisRun ? "created" : "unchanged";
    const { error: insertError } = await admin
      .from("workspace_members")
      .insert({
        workspace_id: membership.workspaceId,
        user_id: membership.userId,
      });
    if (insertError) throw failure(`Could not add ${label}`, insertError);
    return "created";
  }

  // Insert only when missing: the Free plan's member limit checks every
  // insert, including an upsert of a row that already exists.
  if (!data) {
    const { error: insertError } = await admin
      .from("workspace_members")
      .insert({
        workspace_id: membership.workspaceId,
        user_id: membership.userId,
        ...TEAMMATE_ACCESS,
      });
    if (insertError) throw failure(`Could not add ${label}`, insertError);
    return "created";
  }
  if (
    data.documents_access === TEAMMATE_ACCESS.documents_access &&
    data.data_rooms_access_all === TEAMMATE_ACCESS.data_rooms_access_all
  ) {
    return "unchanged";
  }
  const { error: updateError } = await admin
    .from("workspace_members")
    .update(TEAMMATE_ACCESS)
    .eq("workspace_id", membership.workspaceId)
    .eq("user_id", membership.userId);
  if (updateError) throw failure(`Could not update ${label}`, updateError);
  return "updated";
};

const main = async (): Promise<void> => {
  const target = resolveTarget();
  const admin: Admin = createClient<Database>(
    target.url,
    target.serviceRoleKey,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    },
  );
  const data = seedLocalData();
  const counts = emptySeedCounts();

  for (const person of [data.owner, data.teammate, ...data.outsideViewers]) {
    let outcome = await ensureUser(admin, person);
    const isWorkspacePerson =
      person.id === data.owner.id || person.id === data.teammate.id;
    if (isWorkspacePerson) {
      const profileChanged = await ensureWorkspacePersonProfile(admin, person);
      if (profileChanged && outcome === "unchanged") outcome = "updated";
    }
    counts.users[outcome] += 1;
  }

  const createdWorkspaceIds = new Set<string>();
  for (const workspace of data.workspaces) {
    const outcome = await ensureWorkspace(admin, workspace, data.owner.id);
    if (outcome === "created") createdWorkspaceIds.add(workspace.id);
    counts.workspaces[outcome] += 1;
    // The plan comes before the teammate: a workspace without a plan counts
    // as Free, which takes no second member.
    counts.subscriptions[await ensureSubscription(admin, workspace)] += 1;
  }

  const workspaceNames = new Map(
    data.workspaces.map((workspace) => [workspace.id, workspace.name]),
  );
  for (const membership of data.memberships) {
    const who =
      membership.role === "owner" ? data.owner.email : data.teammate.email;
    const label = `${who} in ${workspaceNames.get(membership.workspaceId)}`;
    const outcome = await ensureMembership(
      admin,
      membership,
      label,
      createdWorkspaceIds.has(membership.workspaceId),
    );
    counts.members[outcome] += 1;
  }

  console.log(`Seeded the Supabase at ${new URL(target.url).host}.`);
  for (const line of formatSeedReport(counts)) console.log(`  ${line}`);
  console.log("");
  console.log(
    `Sign in at http://localhost:3000/auth/sign-in as ${data.owner.email} ` +
      `(owner of ${data.workspaces.map((workspace) => workspace.name).join(", ")}) ` +
      `or ${data.teammate.email} (teammate in the paid ones); ` +
      `the sign-in code arrives in Mailpit${target.mailpitUrl ? ` (${target.mailpitUrl})` : ""}.`,
  );
  console.log(
    `Outside viewers for link gates: ${data.outsideViewers
      .map((viewer) => viewer.email)
      .join(", ")}.`,
  );
};

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`seed:local: ${message}`);
  process.exitCode = 1;
});
