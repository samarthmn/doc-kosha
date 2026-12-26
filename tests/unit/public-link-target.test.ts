import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";

import { NextRequest } from "next/server";

// Minimal server env so the service client can be built.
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

// The "server-only" marker throws outside a Next server build.
const nodeRequire = createRequire(import.meta.url);
const serverOnlyPath = nodeRequire.resolve("server-only");
nodeRequire.cache[serverOnlyPath] = {
  id: serverOnlyPath,
  filename: serverOnlyPath,
  loaded: true,
  exports: {},
} as unknown as NodeJS.Module;

// A public link opens a document only when both belong together: the document
// is in the link's workspace and, when the link names a room, in that room.
// The shared decision and the legacy gates give the same answers.

const id = (n: number): string =>
  `92000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const WORKSPACE = id(1);
const OTHER_WORKSPACE = id(2);
const ROOM_A = id(10);
const ROOM_B = id(11);
const LIBRARY_FILE = id(20);
const ROOM_A_FILE = id(21);
const ROOM_A_SECOND_FILE = id(22);
const ROOM_B_FILE = id(23);
const OTHER_WORKSPACE_FILE = id(24);
const OTHER_WORKSPACE_FILE_IN_ROOM_A = id(25);
const WATERMARK = id(30);
const OTHER_WORKSPACE_WATERMARK = id(31);
const VIEWER = "viewer@example.test";

type Row = Record<string, unknown>;

const document = (
  documentId: string,
  workspaceId: string,
  dataRoomId: string | null,
): Row => ({
  id: documentId,
  title: documentId,
  file_type: "png",
  num_pages: null,
  storage_path: `workspaces/${workspaceId}/${documentId}.png`,
  converted_storage_path: null,
  conversion_status: "completed",
  workspace_id: workspaceId,
  data_room_id: dataRoomId,
  folder_id: null,
  size_bytes: 1,
});

const link = (n: number, fields: Row): Row => ({
  id: id(n),
  workspace_id: WORKSPACE,
  document_id: null,
  data_room_id: null,
  folder_id: null,
  name: "Link",
  access: "public",
  password_hash: null,
  expires_at: null,
  revoked_at: null,
  open_once: false,
  can_download: true,
  email_verification: false,
  nda_gate: false,
  nda_template_snapshot_html: null,
  collect_email_for_analytics: false,
  apply_watermark: false,
  watermark_id: null,
  dynamic_watermark_email: false,
  dynamic_watermark_ip: false,
  dynamic_watermark_datetime: false,
  public_language_override: "en",
  show_feedback: false,
  comments_enabled: true,
  ...fields,
});

const LINKS = {
  library: link(40, { document_id: LIBRARY_FILE }),
  fileOfRoom: link(41, { document_id: ROOM_A_FILE }),
  fileAndItsRoom: link(42, { document_id: ROOM_A_FILE, data_room_id: ROOM_A }),
  fileAndAnotherRoom: link(43, {
    document_id: ROOM_B_FILE,
    data_room_id: ROOM_A,
  }),
  otherWorkspaceFile: link(44, { document_id: OTHER_WORKSPACE_FILE }),
  otherWorkspaceFileAndRoom: link(45, {
    document_id: OTHER_WORKSPACE_FILE,
    data_room_id: ROOM_A,
  }),
  room: link(46, { data_room_id: ROOM_A }),
  roomOfOtherWorkspace: link(47, {
    data_room_id: ROOM_A,
    workspace_id: OTHER_WORKSPACE,
  }),
};
type LinkName = keyof typeof LINKS;

const tables: Record<string, Row[]> = {
  links: Object.values(LINKS),
  documents: [
    document(LIBRARY_FILE, WORKSPACE, null),
    document(ROOM_A_FILE, WORKSPACE, ROOM_A),
    document(ROOM_A_SECOND_FILE, WORKSPACE, ROOM_A),
    document(ROOM_B_FILE, WORKSPACE, ROOM_B),
    document(OTHER_WORKSPACE_FILE, OTHER_WORKSPACE, null),
    document(OTHER_WORKSPACE_FILE_IN_ROOM_A, OTHER_WORKSPACE, ROOM_A),
  ],
  data_rooms: [ROOM_A, ROOM_B].map((roomId) => ({
    id: roomId,
    name: "Room",
    description: null,
    workspace_id: WORKSPACE,
    created_at: "2026-12-26T00:00:00Z",
    is_disabled: false,
  })),
  watermarks: [
    { id: WATERMARK, workspace_id: WORKSPACE },
    { id: OTHER_WORKSPACE_WATERMARK, workspace_id: OTHER_WORKSPACE },
  ].map((row) => ({
    ...row,
    name: "Watermark",
    definition: { mode: "text", text: "Confidential" },
    image_storage_path: null,
  })),
  workspaces: [WORKSPACE, OTHER_WORKSPACE].map((workspaceId) => ({
    id: workspaceId,
    name: "Workspace",
  })),
};

/** The database's answer for `resolve_public_link` on a refused link. */
const REFUSED = { code: "P0001", message: "NOT_FOUND" };

const respond = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A small PostgREST over `tables`; `eq` and `in` filters are applied. */
const fakeRest = async (input: RequestInfo | URL): Promise<Response> => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const name = url.pathname.split("/").pop() as string;
  if (url.pathname.includes("/rpc/")) {
    if (name === "workspace_has_entitlement") return respond(true);
    if (name === "resolve_public_link") return respond(REFUSED, 400);
    return respond(null);
  }
  let rows = tables[name] ?? [];
  for (const [column, filter] of url.searchParams) {
    if (filter.startsWith("eq.")) {
      rows = rows.filter((row) => String(row[column]) === filter.slice(3));
    } else if (filter.startsWith("in.(")) {
      const values = filter.slice(4, -1).split(",");
      rows = rows.filter((row) => values.includes(String(row[column])));
    }
  }
  const offset = Number(url.searchParams.get("offset") ?? 0);
  return respond(rows.slice(offset));
};

const originalFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = fakeRest as typeof fetch;
});
after(() => {
  globalThis.fetch = originalFetch;
});

const load = async () => {
  const [
    decision,
    serviceClient,
    accessCookie,
    cookies,
    cookieNames,
    file,
    download,
    signedUrl,
    watermark,
    merged,
    zip,
    events,
    ndaSign,
    resolve,
  ] = await Promise.all([
    import("@/modules/public-links/server/accessDecision"),
    import("@/lib/supabase/serviceClient"),
    import("@/server/linkAccessCookie"),
    import("@/server/cookieHelper"),
    import("@/server/cookieConstants"),
    import("@/app/api/public/links/file/legacy"),
    import("@/app/api/public/links/download/legacy"),
    import("@/app/api/public/links/signed-url/legacy"),
    import("@/app/api/public/links/watermark/legacy"),
    import("@/app/api/public/links/download-merged/legacy"),
    import("@/app/api/public/links/download-zip/legacy"),
    import("@/app/api/public/events/legacy"),
    import("@/app/api/public/links/nda/sign/legacy"),
    import("@/app/api/public/links/resolve/legacy"),
  ]);
  return {
    ...decision,
    ...serviceClient,
    ...accessCookie,
    ...cookies,
    ...cookieNames,
    legacy: {
      file: file.legacyFileGate,
      download: download.legacyDownloadGate,
      "signed-url": signedUrl.legacySignedUrlGate,
      watermark: watermark.legacyWatermarkGate,
      "download-merged": merged.legacyMergedDownloadGate,
      "download-zip": zip.legacyZipDownloadGate,
      events: events.legacyEventsGate,
      "nda.sign": ndaSign.legacyNdaSignGate,
      resolve: resolve.legacyResolveGate,
    },
  };
};

type Operation = keyof Awaited<ReturnType<typeof load>>["legacy"];
type Target = { documentId?: string; dataRoomId?: string };
type Answer = { status: number; access: Record<string, unknown> | null };

/** Runs one operation on both paths, for a viewer who holds every cookie. */
const ask = async (
  operation: Operation,
  linkName: LinkName,
  target: Target,
  linkFields: Row = {},
): Promise<{ shared: Answer; legacy: Answer }> => {
  const app = await load();
  const row = LINKS[linkName];
  const linkId = row.id as string;
  const scopes = [
    ["document", target.documentId],
    ["data_room", target.dataRoomId],
  ] as const;
  const cookie = scopes
    .filter(([, resourceId]) => resourceId)
    .flatMap(([resourceType, value]) => {
      const scope = { resourceType, resourceId: value as string, linkId };
      return [
        `${app.getAccessCookieKey(resourceType, scope.resourceId, linkId)}=${app.signLinkAccessCookie({ ...scope, passwordHash: null })}`,
        `${app.getEmailCookieKey(resourceType, scope.resourceId, linkId)}=${app.signVerifiedEmailCookie({ ...scope, email: VIEWER, exp: Date.now() + 60_000 })}`,
      ];
    })
    .join("; ");
  const request = () =>
    new NextRequest("http://localhost:3000/api/public/links", {
      headers: { cookie, host: "localhost:3000" },
    });
  const supabase = app.createSupabaseServiceClient();
  const input = {
    linkId,
    ...target,
    requestId: "request",
    ...(operation === "events"
      ? {
          resourceId: target.documentId ?? target.dataRoomId,
          resourceType: target.documentId ? "document" : "data_room",
        }
      : {}),
  };
  const read = async (answer: unknown): Promise<Answer> =>
    answer instanceof Response
      ? { status: answer.status, access: null }
      : { status: 200, access: answer as Record<string, unknown> };

  const saved = { ...row };
  Object.assign(row, linkFields);
  try {
    const decision = await app.decidePublicLinkAccess({
      operation,
      request: request(),
      supabase,
      ...input,
    } as never);
    const legacyGate = app.legacy[operation] as unknown as (
      gateInput: object,
    ) => Promise<unknown>;
    return {
      shared: await read(app.accessOrResponse(decision as never)),
      legacy: await read(
        await legacyGate({ req: request(), supabase, ...input }),
      ),
    };
  } finally {
    Object.assign(row, saved);
  }
};

const NDA = { nda_gate: true, nda_template_snapshot_html: "<p>Terms</p>" };
const SINGLE_FILE_OPERATIONS: [Operation, Row][] = [
  ["file", {}],
  ["download", {}],
  ["signed-url", {}],
  ["watermark", { apply_watermark: true }],
  ["events", {}],
  ["nda.sign", NDA],
];

for (const [operation, fields] of SINGLE_FILE_OPERATIONS) {
  test(`${operation}: a document link opens its own document`, async () => {
    for (const [name, documentId] of [
      ["library", LIBRARY_FILE],
      ["fileOfRoom", ROOM_A_FILE],
      ["fileAndItsRoom", ROOM_A_FILE],
    ] as const) {
      const answers = await ask(operation, name, { documentId }, fields);
      assert.equal(answers.shared.status, 200, `shared: ${name}`);
      assert.equal(answers.legacy.status, 200, `legacy: ${name}`);
    }
  });

  test(`${operation}: a document of another workspace or room is not found`, async () => {
    for (const [name, documentId] of [
      ["otherWorkspaceFile", OTHER_WORKSPACE_FILE],
      ["otherWorkspaceFileAndRoom", OTHER_WORKSPACE_FILE],
      ["fileAndAnotherRoom", ROOM_B_FILE],
    ] as const) {
      const answers = await ask(operation, name, { documentId }, fields);
      assert.equal(answers.shared.status, 404, `shared: ${name}`);
      assert.equal(answers.legacy.status, 404, `legacy: ${name}`);
    }
  });
}

for (const [operation, fields] of [
  ["file", {}],
  ["download", {}],
  ["signed-url", {}],
  ["watermark", { apply_watermark: true }],
  ["resolve", {}],
] as [Operation, Row][]) {
  test(`${operation}: a room link opens every document of its room`, async () => {
    for (const name of ["room", "fileAndItsRoom"] as const) {
      for (const documentId of [ROOM_A_FILE, ROOM_A_SECOND_FILE]) {
        const target = { documentId, dataRoomId: ROOM_A };
        const answers = await ask(operation, name, target, fields);
        assert.equal(answers.shared.status, 200, `shared: ${name}`);
        assert.equal(answers.legacy.status, 200, `legacy: ${name}`);
      }
    }
  });

  test(`${operation}: a room link opens nothing outside its room`, async () => {
    for (const [name, documentId] of [
      ["room", ROOM_B_FILE],
      ["room", LIBRARY_FILE],
      ["room", OTHER_WORKSPACE_FILE_IN_ROOM_A],
      ["fileAndAnotherRoom", ROOM_B_FILE],
      ["roomOfOtherWorkspace", ROOM_A_FILE],
    ] as const) {
      const target = { documentId, dataRoomId: ROOM_A };
      const { shared, legacy } = await ask(operation, name, target, fields);
      assert.ok([403, 404].includes(shared.status), `shared: ${name}`);
      assert.equal(legacy.status, shared.status, `legacy: ${name}`);
    }
  });
}

for (const operation of ["download-merged", "download-zip"] as const) {
  test(`${operation}: a room link takes the files of its room and workspace`, async () => {
    const target = { dataRoomId: ROOM_A };
    const { shared, legacy } = await ask(operation, "room", target);
    for (const { access } of [shared, legacy]) {
      const documents = (access?.documents ?? []) as { id: string }[];
      assert.deepEqual(documents.map((row) => row.id).sort(), [
        ROOM_A_FILE,
        ROOM_A_SECOND_FILE,
      ]);
    }
    const mismatched = await ask(operation, "roomOfOtherWorkspace", target);
    assert.equal(mismatched.shared.status, 404);
    assert.equal(mismatched.legacy.status, 404);
  });
}

test("events: a room link of another workspace is not found", async () => {
  const target = { dataRoomId: ROOM_A };
  assert.equal((await ask("events", "room", target)).shared.status, 200);
  assert.equal((await ask("events", "room", target)).legacy.status, 200);
  const answers = await ask("events", "roomOfOtherWorkspace", target);
  assert.equal(answers.shared.status, 404);
  assert.equal(answers.legacy.status, 404);
});

test("comments: a link reads the comments of its own document", async () => {
  const app = await load();
  const { legacyCommentsAccess } =
    await import("@/modules/comments/server/legacyAccess");
  for (const [name, status] of [
    ["library", 200],
    ["fileOfRoom", 200],
    ["fileAndItsRoom", 200],
    ["otherWorkspaceFile", 404],
    ["fileAndAnotherRoom", 404],
  ] as const) {
    const linkId = LINKS[name].id as string;
    const documentId = LINKS[name].document_id as string;
    const accessCookie = app.signLinkAccessCookie({
      resourceType: "document",
      resourceId: documentId,
      linkId,
      passwordHash: null,
    });
    const request = new NextRequest("http://localhost:3000/api/public/links", {
      headers: {
        cookie: `${app.getAccessCookieKey("document", documentId, linkId)}=${accessCookie}`,
      },
    });
    const shared = await app.decidePublicLinkAccess({
      operation: "comments.list",
      request,
      linkId,
      documentId,
    });
    assert.equal(shared.allowed ? 200 : shared.status, status, name);
    const legacy = await legacyCommentsAccess(request, {
      linkId,
      documentId,
    }).then(
      () => 200,
      (error: { status: number }) => error.status,
    );
    assert.equal(legacy, status, name);
  }
});

const resolveRequest = (body: object): NextRequest =>
  new NextRequest("http://localhost:3000/api/public/links/resolve", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { host: "localhost:3000" },
  });

test("resolve: a link the database refuses is answered as not found", async () => {
  const app = await load();
  const { handleResolve } =
    await import("@/app/api/public/links/resolve/handler");
  for (const name of ["otherWorkspaceFile", "fileAndAnotherRoom"] as const) {
    const { id: linkId, document_id: documentId } = LINKS[name];
    const response = await handleResolve(
      resolveRequest({ linkId, documentId }),
      app.legacy.resolve,
    );
    assert.equal(response.status, 404, name);
    assert.equal((await response.json()).code, "NOT_FOUND", name);
    assert.equal(response.headers.get("set-cookie"), null, name);
  }
});

test("resolve: a room lists the documents of its own workspace", async () => {
  const app = await load();
  const { handleResolve } =
    await import("@/app/api/public/links/resolve/handler");
  const response = await handleResolve(
    resolveRequest({ linkId: LINKS.room.id, dataRoomId: ROOM_A }),
    app.legacy.resolve,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { documents: { id: string }[] };
  assert.deepEqual(body.documents.map((row) => row.id).sort(), [
    ROOM_A_FILE,
    ROOM_A_SECOND_FILE,
  ]);
});

test("watermark: a link draws a template of its own workspace only", async () => {
  const { handleWatermark } =
    await import("@/app/api/public/links/watermark/handler");
  const draw = async (watermarkId: string) => {
    const response = await handleWatermark(
      resolveRequest({ linkId: LINKS.library.id, documentId: LIBRARY_FILE }),
      async () => ({
        allowed: true,
        link: { workspace_id: WORKSPACE, watermark_id: watermarkId },
      }),
    );
    return (await response.json()) as { apply: boolean };
  };
  assert.equal((await draw(WATERMARK)).apply, true);
  assert.equal((await draw(OTHER_WORKSPACE_WATERMARK)).apply, false);
});

test("access lists: a rule counts under the workspace of its link", async () => {
  const app = await load();
  const { fetchLinkAllowlistStatus } = await import("@/server/linkAllowlist");
  const { fetchLinkAlcViewerSeeds, isAlcSeedEmpty } =
    await import("@/server/linkAlc");
  const supabase = app.createSupabaseServiceClient();
  const linkId = LINKS.room.id as string;
  const rule = (workspaceId: string, fields: Row = {}): Row => ({
    id: id(50),
    link_id: linkId,
    workspace_id: workspaceId,
    email: VIEWER,
    ...fields,
  });
  const names = [
    "link_allowed_emails",
    "link_alc_allowed_emails",
    "link_alc_allowed_folders_emails",
    "link_alc_allowed_documents_emails",
  ];
  try {
    for (const [workspaceId, counts] of [
      [WORKSPACE, true],
      [OTHER_WORKSPACE, false],
    ] as const) {
      tables.link_allowed_emails = [rule(workspaceId)];
      const status = await fetchLinkAllowlistStatus(supabase, linkId, VIEWER);
      assert.equal(status.emailAllowed, counts);
      for (const [name, fields] of [
        ["link_alc_allowed_emails", {}],
        ["link_alc_allowed_folders_emails", { folder_id: id(51) }],
        ["link_alc_allowed_documents_emails", { document_id: ROOM_A_FILE }],
      ] as const) {
        tables[name] = [rule(workspaceId, fields)];
        const seeds = await fetchLinkAlcViewerSeeds(supabase, {
          linkId,
          workspaceId: WORKSPACE,
          viewerEmail: VIEWER,
        });
        assert.equal(isAlcSeedEmpty(seeds), !counts, name);
        delete tables[name];
      }
    }
  } finally {
    for (const name of names) delete tables[name];
  }
});
