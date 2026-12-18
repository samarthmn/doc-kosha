// The local seed's data and rules, kept free of I/O so unit tests can check
// them. `scripts/seed-local.ts` writes this data to the local Supabase.
import type { PlanId } from "../src/modules/billing/types";

/** Only the owner sets this, to exactly "1", to seed a Supabase elsewhere. */
export const SEED_ALLOW_REMOTE_ENV = "DOCKOSHA_SEED_ALLOW_REMOTE";

const LOCAL_HOSTNAMES: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
]);

export type SeedPerson = Readonly<{
  id: string;
  email: string;
  fullName: string;
}>;

export type SeedWorkspace = Readonly<{
  id: string;
  name: string;
  planId: PlanId;
}>;

export type SeedMembership = Readonly<{
  workspaceId: string;
  userId: string;
  role: "owner" | "teammate";
}>;

export type SeedData = Readonly<{
  owner: SeedPerson;
  teammate: SeedPerson;
  outsideViewers: readonly SeedPerson[];
  workspaces: readonly SeedWorkspace[];
  memberships: readonly SeedMembership[];
}>;

/** What the teammate may do in each workspace they belong to. */
export const TEAMMATE_ACCESS = {
  documents_access: "editor",
  data_rooms_access_all: "editor",
} as const;

/** Every seed row has a fixed id, so running the seed again changes nothing. */
export const seedLocalData = (): SeedData => {
  const owner: SeedPerson = {
    id: "5eed0001-0000-4000-8000-000000000001",
    email: "owner@seed.test",
    fullName: "Seed Owner",
  };
  const teammate: SeedPerson = {
    id: "5eed0001-0000-4000-8000-000000000002",
    email: "teammate@seed.test",
    fullName: "Seed Teammate",
  };
  const outsideViewers: SeedPerson[] = [
    {
      id: "5eed0001-0000-4000-8000-000000000003",
      email: "ana@alpha.test",
      fullName: "Ana Alpha",
    },
    {
      id: "5eed0001-0000-4000-8000-000000000004",
      email: "ben@alpha.test",
      fullName: "Ben Alpha",
    },
    {
      id: "5eed0001-0000-4000-8000-000000000005",
      email: "cleo@beta.test",
      fullName: "Cleo Beta",
    },
  ];
  const workspaces: SeedWorkspace[] = [
    {
      id: "5eed0002-0000-4000-8000-000000000001",
      name: "Seed Free",
      planId: "free",
    },
    {
      id: "5eed0002-0000-4000-8000-000000000002",
      name: "Seed Essential",
      planId: "essential",
    },
    {
      id: "5eed0002-0000-4000-8000-000000000003",
      name: "Seed Plus",
      planId: "plus",
    },
    {
      id: "5eed0002-0000-4000-8000-000000000004",
      name: "Seed Max",
      planId: "max",
    },
  ];
  // The owner creates every workspace. Free workspaces include one owner
  // only (the database refuses a second member), so the teammate joins the
  // paid ones.
  const memberships: SeedMembership[] = [
    ...workspaces.map((workspace): SeedMembership => ({
      workspaceId: workspace.id,
      userId: owner.id,
      role: "owner",
    })),
    ...workspaces
      .filter((workspace) => workspace.planId !== "free")
      .map((workspace): SeedMembership => ({
        workspaceId: workspace.id,
        userId: teammate.id,
        role: "teammate",
      })),
  ];
  return { owner, teammate, outsideViewers, workspaces, memberships };
};

const hostnameOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
};

/**
 * Refuses any Supabase that is not on this machine unless
 * DOCKOSHA_SEED_ALLOW_REMOTE is exactly "1". Names only the host, never the
 * rest of the URL.
 */
export const assertSeedTargetAllowed = (
  supabaseUrl: string,
  env: Readonly<Record<string, string | undefined>>,
): void => {
  const hostname = hostnameOf(supabaseUrl);
  if (hostname === null) {
    throw new Error("Refusing to seed: the Supabase URL is not a valid URL.");
  }
  if (LOCAL_HOSTNAMES.has(hostname)) return;
  if (env[SEED_ALLOW_REMOTE_ENV] === "1") return;
  throw new Error(
    `Refusing to seed the Supabase at ${hostname}: the seed writes only to a ` +
      `local Supabase (localhost or 127.0.0.1). Only the owner may seed ` +
      `another one, by setting ${SEED_ALLOW_REMOTE_ENV}=1.`,
  );
};

const unquote = (value: string): string => {
  const trimmed = value.trim();
  const first = trimmed.charAt(0);
  const isQuoted =
    trimmed.length >= 2 &&
    (first === '"' || first === "'") &&
    trimmed.endsWith(first);
  return isQuoted ? trimmed.slice(1, -1) : trimmed;
};

/** Reads the values the seed needs from `supabase status -o env` output. */
export const parseSupabaseStatusEnv = (
  output: string,
): {
  apiUrl: string | undefined;
  serviceRoleKey: string | undefined;
  mailpitUrl: string | undefined;
} => {
  const values = new Map<string, string>();
  for (const line of output.split(/\r?\n/u)) {
    const match = /^([A-Z0-9_]+)=(.*)$/u.exec(line.trim());
    if (match) values.set(match[1], unquote(match[2]));
  }
  return {
    apiUrl: values.get("API_URL"),
    serviceRoleKey: values.get("SERVICE_ROLE_KEY"),
    mailpitUrl: values.get("MAILPIT_URL") ?? values.get("INBUCKET_URL"),
  };
};

const SEED_KINDS = ["users", "workspaces", "subscriptions", "members"] as const;

type SeedKind = (typeof SEED_KINDS)[number];
export type SeedOutcome = "created" | "updated" | "unchanged";
type SeedCounts = Record<SeedKind, Record<SeedOutcome, number>>;

export const emptySeedCounts = (): SeedCounts => ({
  users: { created: 0, updated: 0, unchanged: 0 },
  workspaces: { created: 0, updated: 0, unchanged: 0 },
  subscriptions: { created: 0, updated: 0, unchanged: 0 },
  members: { created: 0, updated: 0, unchanged: 0 },
});

const describeCounts = (counts: Record<SeedOutcome, number>): string =>
  `${counts.created} created, ${counts.updated} updated, ${counts.unchanged} unchanged`;

/** One line per kind of row, then the total. */
export const formatSeedReport = (counts: SeedCounts): string[] => {
  const total: Record<SeedOutcome, number> = {
    created: 0,
    updated: 0,
    unchanged: 0,
  };
  const lines = SEED_KINDS.map((kind) => {
    const kindCounts = counts[kind];
    total.created += kindCounts.created;
    total.updated += kindCounts.updated;
    total.unchanged += kindCounts.unchanged;
    return `${kind}: ${describeCounts(kindCounts)}`;
  });
  return [...lines, `total: ${describeCounts(total)}`];
};
