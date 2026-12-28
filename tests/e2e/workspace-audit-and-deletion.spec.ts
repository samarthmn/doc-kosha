import { createClient } from "@supabase/supabase-js";
import { expect, test, type Page } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import { DATA_ROOM_STORAGE_BUCKET_NAME } from "../../src/lib/constants";
import type { Database } from "../../src/types/generated/supabase";
import { signInWithEmailOtp } from "./helpers/auth";
import {
  addRestrictedMember,
  countDocumentLifecycleRows,
  getAuthUserIdByEmail,
  insertDataRoom,
  insertDocumentFixture,
  insertFolder,
  insertLink,
} from "./helpers/db";
import { getE2EEnv } from "./helpers/env";
import { waitForMailpitMessages } from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";
import {
  expectTestObjectExists,
  expectTestObjectMissing,
  putTestObject,
  type TestStorageObject,
} from "./helpers/storage";

// The owner's audit log for the whole workspace, the email about changed room
// access, a link to one page of a document, and deleting a workspace that
// holds a filled data room.

const makePdf = async (pages: string[]): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  for (const text of pages) {
    pdf.addPage([612, 792]).drawText(text, { x: 72, y: 700, size: 14 });
  }
  return pdf.save();
};

/** A room with a folder, a three-page PDF in storage and a member's access. */
const fillRoom = async (page: Page) => {
  const { email, workspaceId, workspaceName } =
    await provisionCoreWorkspace(page);
  const userId = await getAuthUserIdByEmail(email);
  const room = await insertDataRoom({
    workspaceId,
    userId,
    name: uniqueName("Deal"),
  });
  const folder = await insertFolder({
    workspaceId,
    userId,
    dataRoomId: room.id,
    name: "Contracts",
  });
  const object: TestStorageObject = {
    logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME,
    path: `workspaces/${workspaceId}/data-rooms/${room.id}/folders/root/${crypto.randomUUID()}.pdf`,
  };
  await putTestObject(object, await makePdf(["First", "Second", "Third"]));
  const document = await insertDocumentFixture({
    workspaceId,
    createdBy: userId,
    title: "Lease.pdf",
    storagePath: object.path,
    dataRoomId: room.id,
  });
  const memberEmail = uniqueEmail("room-member");
  const member = await addRestrictedMember({ workspaceId, email: memberEmail });
  return {
    workspaceId,
    workspaceName,
    userId,
    room,
    folder,
    object,
    document,
    memberEmail,
    memberId: member.userId,
  };
};

const setAccess = async (
  page: Page,
  args: { dataRoomId: string; userId: string; accessLevel: string },
) => {
  const response = await page.request.patch("/api/data-rooms/access", {
    data: args,
  });
  expect(response.status(), await response.text()).toBe(200);
};

test("the owner's audit log lists moves, folder changes and room access with names; the member gets an email and no audit tab", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const place = await fillRoom(page);
  const inner = await insertFolder({
    workspaceId: place.workspaceId,
    userId: place.userId,
    dataRoomId: place.room.id,
    name: "Old leases",
  });

  const moved = await page.request.post("/api/documents/move", {
    data: {
      documentId: place.document.id,
      destinationFolderId: place.folder.id,
      dataRoomId: place.room.id,
    },
  });
  expect(moved.status(), await moved.text()).toBe(200);
  const movedFolder = await page.request.post("/api/folders/move", {
    data: {
      folderId: inner.id,
      destinationParentId: place.folder.id,
      dataRoomId: place.room.id,
    },
  });
  expect(movedFolder.status(), await movedFolder.text()).toBe(200);
  await setAccess(page, {
    dataRoomId: place.room.id,
    userId: place.memberId,
    accessLevel: "viewer",
  });

  const [mail] = await waitForMailpitMessages({
    to: place.memberEmail,
    contentIncludes: place.room.name,
  });
  expect(mail.content).toContain(place.workspaceName);

  await page.goto("/settings?tab=audit-log");
  const list = page.getByRole("list", { name: "Audit entries" });
  const entry = (action: string) =>
    list.getByRole("listitem").filter({ hasText: action });
  for (const action of ["Moved document", "Moved folder", "Granted access"]) {
    await expect(entry(action)).toHaveCount(1);
    await expect(entry(action)).toContainText("Core Flow Tester");
  }
  await expect(entry("Moved document")).toContainText("Lease.pdf");
  await expect(entry("Granted access")).toContainText(place.room.name);

  // The member may open the room, but the workspace's log is the owner's.
  const context = await browser.newContext();
  const memberPage = await context.newPage();
  await signInWithEmailOtp(memberPage, {
    email: place.memberEmail,
    redirectPath: "/dashboard",
  });
  await memberPage.goto("/settings?tab=audit-log");
  await expect(
    memberPage.getByText("Only the workspace owner can see the audit log."),
  ).toBeVisible({ timeout: 30_000 });
  await expect(memberPage.getByRole("tab", { name: "Audit log" })).toHaveCount(
    0,
  );
  await expect(
    memberPage.getByRole("list", { name: "Audit entries" }),
  ).toHaveCount(0);
  await context.close();
});

test("a link with a page number opens the document at that page", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const place = await fillRoom(page);
  const base = `/data-rooms/${place.room.id}/documents/view/${place.document.id}`;
  const pageOf = (number: number) =>
    page.locator(`[data-page-number="${number}"]`).first();

  await page.goto(`${base}?page=3`);
  await expect(pageOf(3)).toBeInViewport({ ratio: 0.3, timeout: 30_000 });
  // A page that is not there opens the last one; nonsense opens the first.
  await page.goto(`${base}?page=99`);
  await expect(pageOf(3)).toBeInViewport({ ratio: 0.3, timeout: 30_000 });
  await page.goto(`${base}?page=abc`);
  await expect(pageOf(1)).toBeInViewport({ ratio: 0.3, timeout: 30_000 });
});

test("a workspace with a filled data room is deleted at the first try, with its files", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const place = await fillRoom(page);
  await setAccess(page, {
    dataRoomId: place.room.id,
    userId: place.memberId,
    accessLevel: "editor",
  });
  await insertLink({
    workspace_id: place.workspaceId,
    created_by: place.userId,
    data_room_id: place.room.id,
    name: uniqueName("Room link"),
  });
  await expectTestObjectExists(place.object);

  await page.goto("/settings?tab=profile&section=danger-zone");
  await page.getByRole("button", { name: "Delete Workspace" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Workspace" });
  const confirm = dialog.getByRole("button", { name: "Delete Workspace" });
  await expect(confirm).toBeDisabled();
  await dialog
    .locator("#delete-workspace-confirmation")
    .fill(place.workspaceName);
  const answers: number[] = [];
  page.on("response", (response) => {
    if (response.url().endsWith("/api/settings/workspace-delete")) {
      answers.push(response.status());
    }
  });
  await confirm.click();
  await expect(page.getByText("Workspace deleted")).toBeVisible({
    timeout: 60_000,
  });
  expect(answers).toEqual([200]);

  expect(
    await countDocumentLifecycleRows({
      documentIds: [place.document.id],
      folderIds: [place.folder.id],
    }),
  ).toMatchObject({ documents: 0, folders: 0 });
  const env = getE2EEnv();
  const { data, error } = await createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  )
    .from("workspaces")
    .select("id")
    .eq("id", place.workspaceId);
  expect(error).toBeNull();
  expect(data).toEqual([]);
  await expectTestObjectMissing(place.object);
});
