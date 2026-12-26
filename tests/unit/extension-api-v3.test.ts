import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { NextRequest } from "next/server";

import { EXTENSION_API_VERSION } from "../../packages/extension-api/src/index";
import {
  validateClientManifest,
  validateServerManifest,
} from "../../src/extensions/validate";

// Version 3 of the extension API: the app takes only an add-on built for it,
// drops malformed new entries, answers /.well-known/ for exactly the paths the
// add-on names, and asks for a sign-in on add-on screens.

const FEATURE = "rest_api";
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

const base = {
  id: "sample",
  apiVersion: EXTENSION_API_VERSION,
  revision: "test",
  features: [FEATURE],
};

test("an add-on built for another version is refused as a whole", () => {
  assert.equal(EXTENSION_API_VERSION, 3);
  assert.equal(validateServerManifest(base).ok, true);
  assert.equal(validateClientManifest(base).ok, true);
  for (const apiVersion of [1, 2, 4, "3", undefined]) {
    for (const validate of [validateServerManifest, validateClientManifest]) {
      const result = validate({ ...base, apiVersion });
      assert.equal(result.ok, false);
      assert.match(!result.ok ? result.reason : "", /needs 3/);
    }
  }
});

test("malformed entries of version 3 are dropped and named, the rest stays", () => {
  const action = (eventType: string, more: object = {}) => ({
    eventType,
    label: "Did it",
    resourceType: "gadget",
    resourceLabel: "Gadget",
    ...more,
  });
  const result = validateServerManifest({
    ...base,
    wellKnown: {
      "good-document": () => new Response("ok"),
      ":any": () => new Response("no"),
      "../secret": () => new Response("no"),
      broken: "not a function",
    },
    auditActions: [
      action("did_it"),
      action("did_it"),
      action("Not Valid"),
      action("no_label", { label: " " }),
    ],
  });
  assert.ok(result.ok);
  assert.deepEqual(Object.keys(result.manifest.wellKnown ?? {}), [
    "good-document",
  ]);
  assert.deepEqual(
    result.manifest.auditActions?.map(({ eventType }) => eventType),
    ["did_it"],
  );
  assert.equal(result.warnings.length, 6, result.warnings.join("; "));
});

test("/.well-known/ answers only the add-on's own paths, for every website", async (t) => {
  const nodeRequire = createRequire(import.meta.url);
  const replace = (id: string, exports: unknown) => {
    const filename = nodeRequire.resolve(id);
    nodeRequire.cache[filename] = {
      id: filename,
      filename,
      loaded: true,
      exports,
    } as unknown as NodeJS.Module;
  };
  replace("server-only", {});
  let failing = false;
  replace("../../src/extensions/registry.ts", {
    getServerExtensionRegistry: () => ({
      manifest: {
        ...base,
        wellKnown: {
          "sample-document": (
            request: Request,
            context: { path: string[] },
          ) => {
            if (failing) throw new Error("secret detail");
            return Response.json(
              { path: context.path, method: request.method },
              { headers: { "Cache-Control": "max-age=60" } },
            );
          },
        },
      },
      routes: [],
      screens: [],
    }),
  });
  const { GET, OPTIONS } =
    await import("../../src/app/.well-known/[...path]/route");
  const ask = (handler: typeof GET, path: string[], method = "GET") =>
    handler(
      new Request(`http://localhost:3000/.well-known/${path.join("/")}`, {
        method,
      }),
      { params: Promise.resolve({ path }) },
    );

  const found = await ask(GET, ["sample-document"]);
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json(), {
    path: ["sample-document"],
    method: "GET",
  });
  assert.equal(found.headers.get("access-control-allow-origin"), "*");
  assert.equal(found.headers.get("cache-control"), "max-age=60");
  const options = await ask(OPTIONS, ["sample-document"], "OPTIONS");
  assert.equal(options.status, 204);
  for (const path of [
    ["other"],
    ["sample-document", "more"],
    ["constructor"],
    ["__proto__"],
    [],
  ]) {
    assert.equal((await ask(GET, path)).status, 404, path.join("/"));
  }
  failing = true;
  t.mock.method(console, "error", () => undefined);
  const failed = await ask(GET, ["sample-document"]);
  assert.equal(failed.status, 500);
  assert.equal((await failed.text()).includes("secret"), false);
});

test("a signed-out person is asked to sign in on an add-on screen and keeps the page", async () => {
  const { proxy } = await import("@/request-middleware");
  const visit = async (path: string) => {
    const response = await proxy(
      new NextRequest(`http://localhost:3000${path}`, {
        headers: { host: "localhost:3000", "sec-fetch-dest": "document" },
      }),
    );
    const location = response.headers.get("location");
    return location ? new URL(location) : null;
  };
  const target = await visit("/x/sample/page?tab=two");
  assert.equal(target?.pathname, "/auth/sign-in");
  assert.equal(target?.searchParams.get("redirect"), "/x/sample/page?tab=two");
  // Short share links can start with an x, and stay open to everybody.
  assert.equal(await visit("/xk29fm3a"), null);
});
