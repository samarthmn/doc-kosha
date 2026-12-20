import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect } from "@playwright/test";
import { getE2EEnv } from "./env";

// Fails exactly one PostgREST read of one table on the LOCAL Supabase stack,
// so a test can rebuild "one failed read" inside a real server request (the
// app's server reads the database through PostgREST, which a browser test
// cannot intercept).
//
// How: a PostgREST pre-request function (`pgrst.db_pre_request`, set on the
// `authenticator` role, the in-database configuration) checks a one-row arm
// table. The first request for the armed path takes a session advisory lock
// and fails with 400 (P0001, which the Supabase client does not retry).
// GET requests run in read-only transactions, so a counter cannot be
// written; the held lock is the "fired" mark instead, and every later
// request passes. Everything is removed afterwards. The SQL runs through
// `psql` inside the local database container (`supabase_db_<project_id>`).

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0"]);
const PROBE_PATH = "/link_alc_allowed_documents_groups";

const localProjectId = (): string => {
  const config = readFileSync("supabase/config.toml", "utf8");
  const projectId = config.match(/^project_id\s*=\s*"([^"]+)"/m)?.[1];
  if (!projectId) throw new Error("supabase/config.toml has no project_id");
  return projectId;
};
const dbContainer = (): string => `supabase_db_${localProjectId()}`;
const restContainer = (): string => `supabase_rest_${localProjectId()}`;

/** PostgREST's log lines since `since` (an ISO time; it logs to stderr). */
const restLogLines = (since: string): string[] => {
  const logs = spawnSync(
    "docker",
    ["logs", "--since", since, restContainer()],
    {
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  if (logs.status !== 0) {
    throw new Error(`docker logs failed: ${logs.stderr || logs.error}`);
  }
  return `${logs.stdout}${logs.stderr}`
    .split("\n")
    .filter((line) => line.trim() !== "");
};

const sql = (statement: string): string => {
  const apiUrl = getE2EEnv().NEXT_PUBLIC_SUPABASE_URL;
  if (!LOCAL_HOSTS.has(new URL(apiUrl).hostname)) {
    throw new Error(`read faults are local-only; refusing ${apiUrl}`);
  }
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      dbContainer(),
      "psql",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
      "-Atq",
    ],
    { input: statement, encoding: "utf8", timeout: 30_000 },
  ).trim();
};

const INSTALL = `
create schema if not exists e2e_fault;
create table if not exists e2e_fault.armed (
  path text primary key,
  lock_key integer not null
);
create or replace function e2e_fault.pre_request() returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_key integer;
begin
  select a.lock_key into v_key from e2e_fault.armed a
  where a.path = current_setting('request.path', true);
  if not found then return; end if;
  if exists (
    select 1 from pg_catalog.pg_locks l
    where l.locktype = 'advisory' and l.pid = pg_catalog.pg_backend_pid()
      and l.classid = 0 and l.objid = v_key::oid and l.objsubid = 1
      and l.granted
  ) then return; end if;
  if pg_catalog.pg_try_advisory_lock(v_key::bigint) then
    raise exception 'e2e injected read failure on %',
      current_setting('request.path', true) using errcode = 'P0001';
  end if;
end $$;
grant usage on schema e2e_fault to anon, authenticated, service_role;
grant execute on function e2e_fault.pre_request() to anon, authenticated, service_role;
delete from e2e_fault.armed;
alter role authenticator set pgrst.db_pre_request = 'e2e_fault.pre_request';
notify pgrst, 'reload config';
`;

const freshKey = (): number =>
  700_000_000 + Math.floor(Math.random() * 1_000_000_000);

const arm = (path: string): number => {
  const key = freshKey();
  sql(
    `insert into e2e_fault.armed (path, lock_key) values ('${path.replace(/'/g, "''")}', ${key})
     on conflict (path) do update set lock_key = excluded.lock_key;`,
  );
  return key;
};

const disarm = (path: string) =>
  sql(
    `delete from e2e_fault.armed where path = '${path.replace(/'/g, "''")}';`,
  );

/** True once the armed failure has fired (its lock is held). */
const fired = (key: number): boolean =>
  sql(
    `select count(*) from pg_catalog.pg_locks where locktype = 'advisory'
       and classid = 0 and objid = ${key}::oid and objsubid = 1 and granted;`,
  ) !== "0";

const probeStatus = async (): Promise<number> => {
  const env = getE2EEnv();
  const res = await fetch(
    `${env.NEXT_PUBLIC_SUPABASE_URL.replace(/\/+$/, "")}/rest/v1${PROBE_PATH}?select=id&limit=1`,
    {
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      },
    },
  );
  await res.arrayBuffer();
  return res.status;
};

/**
 * Runs `action` with the next read of `path` (a PostgREST path such as
 * "/link_alc_allowed_groups") failing once. Returns the action's result and
 * whether the failure was actually used.
 */
export const withOneFailedRead = async <T>(
  path: string,
  action: () => Promise<T>,
): Promise<{ result: T; fired: boolean }> => {
  sql(INSTALL);
  try {
    // Wait for PostgREST to load the hook: a probe read fails once it does.
    await expect
      .poll(
        async () => {
          arm(PROBE_PATH);
          return probeStatus();
        },
        { timeout: 30_000, intervals: [250, 500, 1_000] },
      )
      .toBe(400);
    disarm(PROBE_PATH);
    const key = arm(path);
    const result = await action();
    const used = fired(key);
    disarm(path);
    return { result, fired: used };
  } finally {
    const cleanupStartedAt = new Date(Date.now() - 1_000).toISOString();
    sql(`delete from e2e_fault.armed;
      alter role authenticator reset pgrst.db_pre_request;
      notify pgrst, 'reload config';`);
    // Drop the function only once PostgREST no longer calls it.
    await expect
      .poll(
        async () => {
          arm(PROBE_PATH);
          const status = await probeStatus();
          disarm(PROBE_PATH);
          return status;
        },
        { timeout: 30_000, intervals: [250, 500, 1_000] },
      )
      .toBe(200);
    sql("drop schema if exists e2e_fault cascade;");
    // Each config or schema reload re-creates PostgREST's connection pool,
    // and a request in flight meanwhile gets a 502 from the gateway. Return
    // only once the reloads have settled: the drop's schema reload is
    // logged, the log stays unchanged between two reads, and a read passes.
    let seen = -1;
    await expect
      .poll(
        async () => {
          const lines = restLogLines(cleanupStartedAt);
          const settled =
            lines.length === seen &&
            /Schema cache loaded/.test(lines.at(-1) ?? "") &&
            (await probeStatus()) === 200;
          seen = lines.length;
          return settled;
        },
        { timeout: 30_000, intervals: [1_000] },
      )
      .toBe(true);
  }
};
