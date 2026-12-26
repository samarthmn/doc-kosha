import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { canEditLinkTarget } from "@/modules/public-links/server/linkEditAccess";

// A link's invites are sent by a person who may edit what the link opens: its
// document, by the document's own rule, or its data room.

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const DOCUMENT_ID = "22222222-2222-4222-8222-222222222222";
const ROOM_ID = "33333333-3333-4333-8333-333333333333";

const documentLink = {
  workspace_id: WORKSPACE_ID,
  document_id: DOCUMENT_ID,
  data_room_id: null,
};
const roomLink = {
  workspace_id: WORKSPACE_ID,
  document_id: null,
  data_room_id: ROOM_ID,
};

type Answers = Record<string, boolean | "error">;

const member = (answers: Answers) => {
  const calls: [string, unknown][] = [];
  const rpc = async (name: string, args: unknown) => {
    calls.push([name, args]);
    const answer = answers[name] ?? false;
    return answer === "error"
      ? { data: null, error: { message: "connection closed" } }
      : { data: answer, error: null };
  };
  return {
    calls,
    client: { rpc } as unknown as Parameters<typeof canEditLinkTarget>[0],
  };
};

test("a document link needs edit rights on its document", async () => {
  const editor = member({ can_edit_document: true });
  assert.equal(await canEditLinkTarget(editor.client, documentLink), true);
  assert.deepEqual(editor.calls, [
    ["can_edit_document", { ws: WORKSPACE_ID, doc_id: DOCUMENT_ID }],
  ]);

  // Edit rights on the library do not cover a document of a room.
  const libraryEditor = member({ can_edit_workspace_documents: true });
  assert.equal(
    await canEditLinkTarget(libraryEditor.client, documentLink),
    false,
  );
});

test("a room link needs edit rights on its room", async () => {
  const editor = member({ can_edit_data_room: true });
  assert.equal(await canEditLinkTarget(editor.client, roomLink), true);
  assert.deepEqual(editor.calls, [
    ["can_edit_data_room", { ws: WORKSPACE_ID, room_id: ROOM_ID }],
  ]);
  assert.equal(await canEditLinkTarget(member({}).client, roomLink), false);
});

test("every target counts, and a failed check refuses", async () => {
  const both = { ...documentLink, data_room_id: ROOM_ID };
  const none = { ...documentLink, document_id: null };
  for (const [answers, link, expected] of [
    [{ can_edit_document: true, can_edit_data_room: true }, both, true],
    [{ can_edit_data_room: true }, both, false],
    [{ can_edit_document: true }, both, false],
    [{ can_edit_document: "error" }, documentLink, false],
    [{ can_edit_data_room: "error" }, roomLink, false],
    [{ can_edit_document: true, can_edit_data_room: true }, none, false],
  ] as [Answers, typeof both, boolean][]) {
    assert.equal(
      await canEditLinkTarget(member(answers).client, link),
      expected,
    );
  }
});

test("the invite route checks the link's target before it reads recipients", () => {
  const source = readFileSync(
    path.join(process.cwd(), "src/app/api/links/invite/route.ts"),
    "utf8",
  );
  const checked = source.indexOf("canEditLinkTarget(supabase, link)");
  const recipients = source.indexOf('.from("link_blocked_emails")');
  assert.ok(checked > 0 && recipients > checked);
});
