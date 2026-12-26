import assert from "node:assert/strict";
import test from "node:test";

import type { SupabaseClient } from "@supabase/supabase-js";
import { NextRequest } from "next/server";

import { handleStorageFileRequest } from "@/app/api/storage/file/handler";
import type { Database } from "@/types/generated/supabase";

// GET and HEAD /api/storage/file: a signed-in member reads a stored file only
// when it belongs to something they may open.

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_WORKSPACE_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const COLLEAGUE_ID = "44444444-4444-4444-8444-444444444444";
const ROOM_ID = "55555555-5555-4555-8555-555555555555";
const DOCUMENT_ID = "66666666-6666-4666-8666-666666666666";

const inWorkspace = (rest: string): string =>
  `workspaces/${WORKSPACE_ID}/${rest}`;

type Row = Record<string, string | null>;
type Table =
  "workspace_members" | "documents" | "document_versions" | "nda_signatures";

/**
 * The member's own session: row-level security leaves only what they may
 * open, so `rows` is what this member can see. Filters are applied for real.
 */
const memberSession = (options: {
  signedIn?: boolean;
  member?: boolean;
  rows?: Partial<Record<Table, Row[]>>;
  failing?: Table;
}) => {
  const tables: string[] = [];
  const rowsOf = (table: Table): Row[] => {
    if (table === "workspace_members") {
      return options.member === false
        ? []
        : [{ workspace_id: WORKSPACE_ID, user_id: USER_ID }];
    }
    return (options.rows?.[table] ?? []).map((row) => ({
      workspace_id: WORKSPACE_ID,
      ...row,
    }));
  };
  const from = (table: Table) => {
    tables.push(table);
    let rows = rowsOf(table);
    const chain = {
      select: () => chain,
      eq: (column: string, value: string) => {
        rows = rows.filter((row) => row[column] === value);
        return chain;
      },
      limit: async (count: number) =>
        options.failing === table
          ? { data: null, error: { message: "connection closed" } }
          : { data: rows.slice(0, count), error: null },
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
    };
    return chain;
  };
  const client = {
    auth: {
      getUser: async () => ({
        data: { user: options.signedIn === false ? null : { id: USER_ID } },
        error: null,
      }),
    },
    from,
  };
  return {
    client: client as unknown as SupabaseClient<Database>,
    tables,
  };
};

type FileRequest = {
  bucket: string;
  path: string;
  workspaceId?: string;
  download?: string;
  method?: "GET" | "HEAD";
  range?: string;
};

const readFile = async (
  session: ReturnType<typeof memberSession>,
  file: FileRequest,
) => {
  const query = new URLSearchParams({
    bucket: file.bucket,
    path: file.path,
    workspaceId: file.workspaceId ?? WORKSPACE_ID,
    ...(file.download ? { download: file.download } : {}),
  });
  const signed: Array<Record<string, unknown>> = [];
  const fetched: Array<{ method?: string; range: string | null }> = [];
  const response = await handleStorageFileRequest(
    new NextRequest(`http://localhost/api/storage/file?${query}`, {
      method: file.method ?? "GET",
      headers: file.range ? { range: file.range } : {},
    }),
    {
      createSupabaseServerClient: async () => session.client,
      presignGetObject: async (options) => {
        signed.push(options);
        return "https://storage.test/signed";
      },
      fetch: async (_url, init) => {
        const range = new Headers(init?.headers).get("range");
        fetched.push({ method: init?.method, range });
        return new Response(init?.method === "HEAD" ? null : "file bytes", {
          status: range ? 206 : 200,
          headers: { "content-type": "application/pdf" },
        });
      },
    },
  );
  return { response, signed, fetched };
};

const assertServed = async (
  session: ReturnType<typeof memberSession>,
  file: FileRequest,
) => {
  const { response, signed } = await readFile(session, file);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "file bytes");
  assert.equal(signed.length, 1);
  assert.equal(signed[0].logicalBucket, file.bucket);
  assert.equal(signed[0].path, file.path);
};

const assertRefused = async (
  session: ReturnType<typeof memberSession>,
  file: FileRequest,
  status = 404,
) => {
  const { response, signed, fetched } = await readFile(session, file);
  assert.equal(response.status, status);
  assert.equal(signed.length, 0, "no storage address is signed");
  assert.equal(fetched.length, 0, "storage is not read");
};

// Every kind of document file, the bucket it is stored in and the row that
// names it.
const documentFiles: Array<{
  name: string;
  bucket: string;
  path: string;
  rows: Partial<Record<Table, Row[]>>;
}> = [
  {
    name: "a document's current file",
    bucket: "documents",
    path: inWorkspace("folders/root/plan__abc.pdf"),
    rows: {
      documents: [{ storage_path: inWorkspace("folders/root/plan__abc.pdf") }],
    },
  },
  {
    name: "a room file",
    bucket: "data-room",
    path: inWorkspace(`data-rooms/${ROOM_ID}/folders/root/plan__abc.pdf`),
    rows: {
      documents: [
        {
          storage_path: inWorkspace(
            `data-rooms/${ROOM_ID}/folders/root/plan__abc.pdf`,
          ),
        },
      ],
    },
  },
  {
    name: "a document's converted copy",
    bucket: "converted-documents",
    path: inWorkspace(`conversion-attempts/${DOCUMENT_ID}/claim.pdf`),
    rows: {
      documents: [
        {
          storage_path: inWorkspace("folders/root/deck__abc.pptx"),
          converted_storage_path: inWorkspace(
            `conversion-attempts/${DOCUMENT_ID}/claim.pdf`,
          ),
        },
      ],
    },
  },
  {
    name: "a room file's converted copy",
    bucket: "converted-data-room",
    path: inWorkspace(`conversion-attempts/${DOCUMENT_ID}/claim.pdf`),
    rows: {
      documents: [
        {
          storage_path: inWorkspace(
            `data-rooms/${ROOM_ID}/folders/root/deck__abc.pptx`,
          ),
          converted_storage_path: inWorkspace(
            `conversion-attempts/${DOCUMENT_ID}/claim.pdf`,
          ),
        },
      ],
    },
  },
  {
    name: "a kept version",
    bucket: "documents",
    path: inWorkspace("folders/root/plan__old.pdf"),
    rows: {
      document_versions: [
        {
          storage_path: inWorkspace("folders/root/plan__old.pdf"),
          state: "available",
        },
      ],
    },
  },
  {
    name: "a kept version's converted copy",
    bucket: "converted-documents",
    path: inWorkspace(`conversion-attempts/${DOCUMENT_ID}/old.pdf`),
    rows: {
      document_versions: [
        {
          storage_path: inWorkspace("folders/root/deck__old.pptx"),
          converted_storage_path: inWorkspace(
            `conversion-attempts/${DOCUMENT_ID}/old.pdf`,
          ),
          state: "available",
        },
      ],
    },
  },
  {
    name: "a signed NDA",
    bucket: "documents",
    path: inWorkspace(`ndas/nda_${DOCUMENT_ID}_viewer_token.pdf`),
    rows: {
      nda_signatures: [
        {
          signed_pdf_path: inWorkspace(
            `ndas/nda_${DOCUMENT_ID}_viewer_token.pdf`,
          ),
        },
      ],
    },
  },
];

for (const file of documentFiles) {
  test(`${file.name} is served to a member who may open its document or room`, async () => {
    await assertServed(memberSession({ rows: file.rows }), file);
  });

  test(`${file.name} is not found for a member who may not`, async () => {
    await assertRefused(memberSession({ rows: {} }), file);
  });
}

test("a file that belongs to nothing the member can see is not found", async () => {
  const session = memberSession({ rows: documentFiles[0].rows });
  for (const [bucket, rest] of [
    ["documents", "folders/root/unknown.pdf"],
    ["documents", `derived-content/${DOCUMENT_ID}/ref/text/part.json`],
    ["data-room", `data-rooms/${ROOM_ID}/folders/root/unknown.pdf`],
    ["converted-documents", `conversion-attempts/${DOCUMENT_ID}/other.pdf`],
  ]) {
    await assertRefused(session, { bucket, path: inWorkspace(rest) });
  }
});

test("a version that is no longer kept is not found", async () => {
  await assertRefused(
    memberSession({
      rows: {
        document_versions: [
          {
            storage_path: inWorkspace("folders/root/plan__old.pdf"),
            state: "pruned",
          },
        ],
      },
    }),
    {
      bucket: "documents",
      path: inWorkspace("folders/root/plan__old.pdf"),
    },
  );
});

test("an original's path does not stand for a converted copy", async () => {
  await assertRefused(memberSession({ rows: documentFiles[0].rows }), {
    bucket: "converted-documents",
    path: documentFiles[0].path,
  });
});

test("branding and watermark images are served to every member", async () => {
  for (const rest of ["logo/logo.png", "watermarks/stamp.png", "logo.png"]) {
    const session = memberSession({});
    await assertServed(session, {
      bucket: "branding-assets",
      path: inWorkspace(rest),
    });
    assert.deepEqual(session.tables, ["workspace_members"]);
  }
});

test("a testimonial headshot is served to the member who uploaded it", async () => {
  await assertServed(memberSession({}), {
    bucket: "branding-assets",
    path: inWorkspace(`testimonials/${USER_ID}/headshot.png`),
  });
  await assertRefused(memberSession({}), {
    bucket: "branding-assets",
    path: inWorkspace(`testimonials/${COLLEAGUE_ID}/headshot.png`),
  });
});

test("the file name, HEAD and range requests work as before", async () => {
  const { path, rows } = documentFiles[0];
  const file = { bucket: "documents", path };

  const named = await readFile(memberSession({ rows }), {
    ...file,
    download: "Plan.pdf",
  });
  assert.equal(
    named.signed[0].responseContentDisposition,
    'attachment; filename="Plan.pdf"',
  );

  const head = await readFile(memberSession({ rows }), {
    ...file,
    method: "HEAD",
  });
  assert.equal(head.response.status, 200);
  assert.equal(await head.response.text(), "");
  assert.deepEqual(head.fetched, [{ method: "HEAD", range: null }]);

  const range = await readFile(memberSession({ rows }), {
    ...file,
    range: "bytes=0-3",
  });
  assert.equal(range.response.status, 206);
  assert.deepEqual(range.fetched, [{ method: "GET", range: "bytes=0-3" }]);

  await assertRefused(memberSession({}), { ...file, method: "HEAD" });
  await assertRefused(memberSession({}), { ...file, range: "bytes=0-3" });
});

test("a signed-out person and a person outside the workspace are refused", async () => {
  const { bucket, path, rows } = documentFiles[0];
  await assertRefused(
    memberSession({ signedIn: false, rows }),
    { bucket, path },
    401,
  );
  await assertRefused(
    memberSession({ member: false, rows }),
    { bucket, path },
    403,
  );
  await assertRefused(
    memberSession({ rows }),
    { bucket, path, workspaceId: OTHER_WORKSPACE_ID },
    403,
  );
});

test("a file is not served while access cannot be checked", async () => {
  for (const failing of [
    "documents",
    "document_versions",
    "nda_signatures",
  ] as const) {
    await assertRefused(
      memberSession({ failing }),
      { bucket: "documents", path: inWorkspace("folders/root/plan.pdf") },
      503,
    );
  }
});
