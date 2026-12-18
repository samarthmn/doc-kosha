import { createClient } from "@supabase/supabase-js";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { Database } from "../../src/types/generated/supabase";
import { signInWithEmailOtp } from "./helpers/auth";
import { getAuthUserIdByEmail, insertDataRoom } from "./helpers/db";
import { getE2EEnv } from "./helpers/env";
import { waitForMailpitMessages } from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail } from "./helpers/random";

// Sprint 3 (DK-70), task 7: a valid invite grants only the access it names.
// An expired, reused, wrong-account or revoked invite grants nothing, and
// only the owner can invite. Invite mail goes to the local Mailpit.

type Service = ReturnType<typeof createClient<Database>>;
let service: Service | null = null;
const db = (): Service => {
  if (service) return service;
  const env = getE2EEnv();
  service = createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
  return service;
};

test.describe("Ground floor: workspace invitations @ground-floor", () => {
  let ownerContext: BrowserContext | undefined;
  let owner: Page;
  let workspaceId: string;
  let ownerId: string;
  let roomA: { id: string };
  let roomB: { id: string };
  const contexts: BrowserContext[] = [];

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    ownerContext = await browser.newContext();
    owner = await ownerContext.newPage();
    const workspace = await provisionCoreWorkspace(owner);
    workspaceId = workspace.workspaceId;
    ownerId = await getAuthUserIdByEmail(workspace.email);
    roomA = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: "Invite room A",
    });
    roomB = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: "Invite room B",
    });
  });

  test.afterAll(async () => {
    for (const context of contexts) await context.close();
    await ownerContext?.close();
  });

  const invite = async (email: string) => {
    const res = await owner.request.post("/api/settings/workspace-invites", {
      data: {
        workspaceId,
        email,
        documentsAccess: "viewer",
        dataRoomsAccessAll: "none",
        dataRooms: [{ dataRoomId: roomA.id, accessLevel: "viewer" }],
      },
    });
    const body = (await res.json()) as { invite?: { id: string } };
    expect(res.status(), JSON.stringify(body)).toBe(201);
    const [mail] = await waitForMailpitMessages({
      to: email,
      contentIncludes: body.invite!.id,
    });
    const link =
      /https?:\/\/[^\s"'<>]*\/auth\/sign-in\?[^\s"'<>]*invite=[^\s"'<>]+/.exec(
        mail.content.replace(/&amp;/g, "&"),
      )?.[0];
    expect(link, "the invite email carries the sign-in link").toBeTruthy();
    return { id: body.invite!.id, link: link! };
  };

  const signedIn = async (
    browser: import("@playwright/test").Browser,
    email: string,
  ) => {
    const context = await browser.newContext();
    contexts.push(context);
    const page = await context.newPage();
    await signInWithEmailOtp(page, { email });
    return { page, userId: await getAuthUserIdByEmail(email) };
  };

  const openInvite = async (page: Page, link: string) => {
    const url = new URL(link);
    await page.goto(`${url.pathname}${url.search}`, {
      waitUntil: "domcontentloaded",
    });
    // The sign-in page sends a signed-in user to the callback, which accepts
    // (or ignores) the invite on the server and then moves on.
    await page.waitForURL(
      (u) => !["/auth/sign-in", "/auth/callback"].includes(u.pathname),
      { timeout: 45_000 },
    );
  };

  const membership = async (userId: string) => {
    const { data: member } = await db()
      .from("workspace_members")
      .select("documents_access, data_rooms_access_all")
      .eq("workspace_id", workspaceId)
      .eq("user_id", userId)
      .maybeSingle();
    const { data: rooms } = await db()
      .from("data_room_members")
      .select("data_room_id, access_level")
      .eq("workspace_id", workspaceId)
      .eq("user_id", userId);
    return { member, rooms: rooms ?? [] };
  };

  const inviteRow = async (id: string) =>
    (
      await db()
        .from("workspace_invites")
        .select("accepted_at, accepted_by")
        .eq("id", id)
        .single()
    ).data;

  test("a valid invite grants exactly its access, once", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const email = uniqueEmail("invitee");
    const sent = await invite(email);
    const invitee = await signedIn(browser, email);
    await openInvite(invitee.page, sent.link);
    await expect
      .poll(async () => (await membership(invitee.userId)).member)
      .toEqual({ documents_access: "viewer", data_rooms_access_all: "none" });
    const granted = await membership(invitee.userId);
    expect(granted.rooms).toEqual([
      { data_room_id: roomA.id, access_level: "viewer" },
    ]);
    expect(granted.rooms.some((r) => r.data_room_id === roomB.id)).toBe(false);
    expect((await inviteRow(sent.id))?.accepted_by).toBe(invitee.userId);

    // The invitee is not the owner and cannot invite anyone.
    const own = await invitee.page.request.post(
      "/api/settings/workspace-invites",
      {
        data: {
          workspaceId,
          email: uniqueEmail("by-member"),
          documentsAccess: "editor",
        },
      },
    );
    expect(own.status()).toBe(403);

    // Reused: removed from the workspace, the same link does not let them back.
    await db()
      .from("data_room_members")
      .delete()
      .eq("workspace_id", workspaceId)
      .eq("user_id", invitee.userId);
    await db()
      .from("workspace_members")
      .delete()
      .eq("workspace_id", workspaceId)
      .eq("user_id", invitee.userId);
    await openInvite(invitee.page, sent.link);
    expect(await membership(invitee.userId)).toEqual({
      member: null,
      rooms: [],
    });
  });

  test("an expired, a revoked or a wrong-account invite grants nothing", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    // Expired.
    const expiredEmail = uniqueEmail("invite-expired");
    const expired = await invite(expiredEmail);
    await db()
      .from("workspace_invites")
      .update({ expires_at: new Date(Date.now() - 60_000).toISOString() })
      .eq("id", expired.id);
    const late = await signedIn(browser, expiredEmail);
    await openInvite(late.page, expired.link);
    expect(await membership(late.userId)).toEqual({ member: null, rooms: [] });
    expect((await inviteRow(expired.id))?.accepted_at).toBeNull();

    // Revoked by the owner.
    const revokedEmail = uniqueEmail("invite-revoked");
    const revoked = await invite(revokedEmail);
    const revoke = await owner.request.delete(
      "/api/settings/workspace-invites",
      {
        data: { workspaceId, inviteId: revoked.id },
      },
    );
    expect(revoke.status(), await revoke.text()).toBeLessThan(300);
    const dropped = await signedIn(browser, revokedEmail);
    await openInvite(dropped.page, revoked.link);
    expect(await membership(dropped.userId)).toEqual({
      member: null,
      rooms: [],
    });

    // Wrong account: someone else opens the link.
    const intendedEmail = uniqueEmail("invite-intended");
    const intended = await invite(intendedEmail);
    const other = await signedIn(browser, uniqueEmail("invite-other"));
    await openInvite(other.page, intended.link);
    expect(await membership(other.userId)).toEqual({ member: null, rooms: [] });
    expect((await inviteRow(intended.id))?.accepted_at).toBeNull();
    // The intended person can still use it afterwards.
    const right = await signedIn(browser, intendedEmail);
    await openInvite(right.page, intended.link);
    await expect
      .poll(async () => (await membership(right.userId)).member)
      .toEqual({ documents_access: "viewer", data_rooms_access_all: "none" });

    // Signed out: inviting needs a session.
    const anonymous = await browser.newContext();
    contexts.push(anonymous);
    const noSession = await anonymous.request.post(
      "/api/settings/workspace-invites",
      {
        data: { workspaceId, email: uniqueEmail("anon-invite") },
      },
    );
    expect(noSession.status()).toBe(401);
  });
});
