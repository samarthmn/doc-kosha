import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach } from "node:test";

import { installFakePostgrest, type FakeTables } from "./helpers/fakePostgrest";

// The job that removes a deleted workspace's files: only once the rows are
// gone, only that workspace's files, again and again until nothing is left and
// the add-on was told.

Object.assign(process.env, {
  NEXT_PUBLIC_APP_ENV: "local",
  NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "dummy",
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: "dummy",
  NEXT_PUBLIC_APP_URL: "http://localhost:3000",
  R2_ACCESS_KEY_ID: "dummy",
  R2_SECRET_ACCESS_KEY: "dummy",
  R2_ENDPOINT: "http://localhost:9000",
  SMTP_HOST: "localhost",
  SMTP_PORT: "1025",
  SENDER_EMAIL: "t@t.co",
  NOTIFICATION_SENDER_EMAIL: "t@t.co",
  FOUNDER_SENDER_EMAIL: "t@t.co",
  SUPABASE_SERVICE_ROLE_KEY: "dummy",
  COOKIE_SECRET: "0123456789abcdef0123456789abcdef",
});

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const nodeRequire = createRequire(import.meta.url);
const replaceModule = (id: string, exports: Record<string, unknown>) => {
  const filename = nodeRequire.resolve(id);
  nodeRequire.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports,
  } as unknown as NodeJS.Module;
};

let files: Set<string>;
let storage: "works" | "keeps" | "down";
let told: unknown[];
let addonAnswers: boolean;
const tables: FakeTables = {};

type Command = {
  constructor: { name: string };
  input: {
    Prefix?: string;
    ContinuationToken?: string;
    Delete?: { Objects: { Key: string }[] };
  };
};
replaceModule("server-only", {});
replaceModule("../../src/server/storage/r2Client.ts", {
  getR2Bucket: () => "bucket",
  getR2Client: () => ({
    send: async ({ input }: Command) => {
      if (storage === "down") throw new Error("storage is down");
      if (input.Delete) {
        if (storage === "keeps") {
          return {
            Errors: input.Delete.Objects.map(() => ({ Code: "SlowDown" })),
          };
        }
        for (const { Key } of input.Delete.Objects) files.delete(Key);
        return {};
      }
      const found = [...files]
        .filter((key) => key.startsWith(input.Prefix ?? ""))
        .sort()
        .filter((key) => key > (input.ContinuationToken ?? ""));
      const page = found.slice(0, 1_000);
      return {
        Contents: page.map((Key) => ({ Key })),
        IsTruncated: found.length > page.length,
        NextContinuationToken: page.at(-1),
      };
    },
  }),
});
replaceModule("../../src/extensions/server.ts", {
  deliverExtensionHook: async (point: string, payload: unknown) => {
    told.push([point, payload]);
    return addonAnswers;
  },
});
installFakePostgrest(tables);

beforeEach(() => {
  storage = "works";
  told = [];
  addonAnswers = true;
  tables.workspaces = [{ id: OTHER }];
  files = new Set([
    ...Array.from(
      { length: 2_300 },
      (_, index) => `documents/workspaces/${WORKSPACE}/folders/${index}.pdf`,
    ),
    `converted-documents/workspaces/${WORKSPACE}/a.pdf`,
    `branding/workspaces/${WORKSPACE}/logo.png`,
    `data-room/workspaces/${WORKSPACE}/b.pdf`,
    `converted-data-room/workspaces/${WORKSPACE}/c.pdf`,
    `documents/workspaces/${OTHER}/keep.pdf`,
  ]);
});

const run = async (
  progress: { objectsDeleted: number; addonTold: boolean } | null = null,
  deadlineAt = Date.now() + 30_000,
) => {
  const { workspaceCleanupJobHandler } =
    await import("../../src/modules/settings/server/workspaceCleanup");
  return workspaceCleanupJobHandler.runStep({
    job: { actor: { type: "member", userId: OTHER } },
    payload: { workspaceId: WORKSPACE },
    progress,
    deadlineAt,
  } as unknown as Parameters<typeof workspaceCleanupJobHandler.runStep>[0]);
};

test("every file of the workspace goes, and nobody else's", async () => {
  const result = await run();
  assert.deepEqual(result, {
    kind: "done",
    progress: { objectsDeleted: 2_304, addonTold: true },
  });
  assert.deepEqual([...files], [`documents/workspaces/${OTHER}/keep.pdf`]);
  assert.deepEqual(told, [
    [
      "workspace.deleted",
      { workspaceId: WORKSPACE, actor: { type: "member", userId: OTHER } },
    ],
  ]);
});

test("while the workspace exists nothing is deleted and nobody is told", async () => {
  tables.workspaces.push({ id: WORKSPACE });
  const before = files.size;
  assert.deepEqual(await run(), { kind: "fail", code: "workspace_exists" });
  assert.equal(files.size, before);
  assert.deepEqual(told, []);
});

test("files that stay, or a storage that is down, are tried again", async (t) => {
  t.mock.method(console, "error", () => undefined);
  for (const mode of ["keeps", "down"] as const) {
    storage = mode;
    assert.deepEqual(await run(), { kind: "retry", code: "files_left" });
  }
  storage = "works";
  assert.equal((await run()).kind, "done");
});

test("an add-on that did not answer is told again, and one that did is not", async () => {
  addonAnswers = false;
  assert.deepEqual(await run(), { kind: "retry", code: "addon_not_told" });
  told = [];
  assert.equal(
    (await run({ objectsDeleted: 5, addonTold: true })).kind,
    "done",
  );
  assert.deepEqual(told, []);
});

test("when the time is over the rest waits for the next step", async () => {
  assert.deepEqual(await run(null, Date.now() - 1), {
    kind: "retry",
    code: "files_left",
  });
});

test("a payload that is no workspace id is refused before any file is listed", async () => {
  const { workspaceCleanupJobHandler } =
    await import("../../src/modules/settings/server/workspaceCleanup");
  for (const workspaceId of ["", "..", "%", `${WORKSPACE}/../${OTHER}`]) {
    assert.equal(
      workspaceCleanupJobHandler.payloadSchema.safeParse({ workspaceId })
        .success,
      false,
      workspaceId,
    );
  }
});
