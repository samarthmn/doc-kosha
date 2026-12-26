import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  canOpenDocument,
  loadThreadForMember,
} from "@/modules/comments/server/memberAccess";
import type { Database } from "@/types/generated/supabase";

// A signed-in member reads, answers and resolves comments on the documents
// they may open. Their own session decides: it returns only those documents.

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const DOCUMENT_ID = "22222222-2222-4222-8222-222222222222";
const THREAD_ID = "33333333-3333-4333-8333-333333333333";

const thread = {
  id: THREAD_ID,
  workspace_id: WORKSPACE_ID,
  document_id: DOCUMENT_ID,
  state: "open",
};

type Row = Record<string, string>;

const client = (
  tables: Record<string, Row[]>,
  error: { message: string } | null = null,
) => {
  const from = (table: string) => {
    let rows = tables[table];
    assert.ok(rows, `unexpected table ${table}`);
    const chain = {
      select: () => chain,
      eq: (column: string, value: string) => {
        rows = rows.filter((row) => row[column] === value);
        return chain;
      },
      maybeSingle: async () => ({ data: error ? null : rows[0], error }),
    };
    return chain;
  };
  return { from } as unknown as SupabaseClient<Database>;
};

const serviceClient = client({ comment_threads: [thread] });
const memberWithAccess = client({
  documents: [{ id: DOCUMENT_ID, workspace_id: WORKSPACE_ID }],
});
const memberWithoutAccess = client({ documents: [] });

test("a member gets the thread of a document they may open", async () => {
  assert.deepEqual(
    await loadThreadForMember({
      memberClient: memberWithAccess,
      serviceClient,
      threadId: THREAD_ID,
    }),
    thread,
  );
});

test("a thread on any other document is like a missing one", async () => {
  assert.equal(
    await loadThreadForMember({
      memberClient: memberWithoutAccess,
      serviceClient,
      threadId: THREAD_ID,
    }),
    null,
  );
  assert.equal(
    await loadThreadForMember({
      memberClient: memberWithAccess,
      serviceClient: client({ comment_threads: [] }),
      threadId: THREAD_ID,
    }),
    null,
  );
});

test("a document is matched with its workspace, and an error closes access", async () => {
  const document = { workspaceId: WORKSPACE_ID, documentId: DOCUMENT_ID };
  assert.equal(await canOpenDocument(memberWithAccess, document), true);
  assert.equal(await canOpenDocument(memberWithoutAccess, document), false);
  assert.equal(
    await canOpenDocument(memberWithAccess, {
      ...document,
      workspaceId: "44444444-4444-4444-8444-444444444444",
    }),
    false,
  );
  assert.equal(
    await canOpenDocument(
      client({ documents: [] }, { message: "connection closed" }),
      document,
    ),
    false,
  );
});

test("each member comment route checks the document before it writes", () => {
  for (const [route, check] of [
    ["reply", "loadThreadForMember({"],
    ["resolve", "loadThreadForMember({"],
    ["thread", "canOpenDocument(supabase, {"],
  ]) {
    const source = readFileSync(
      path.join(process.cwd(), `src/app/api/comments/${route}/route.ts`),
      "utf8",
    );
    const checked = source.indexOf(check);
    const written = source.search(/\.insert\(|\.update\(\{/);
    assert.ok(checked > 0, `${route} checks access`);
    assert.ok(written > checked, `${route} writes after the check`);
  }
});
