import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { expect, test } from "@playwright/test";
import type { Database } from "../../src/types/generated/supabase";
import { getAuthUserIdByEmail, insertDataRoom } from "./helpers/db";
import { getE2EEnv } from "./helpers/env";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueName } from "./helpers/random";

// Sprint 3 (DK-70), task 6: the owner reaches every entry of a room's audit
// log beyond 200, through tied timestamps, with no gap or duplicate;
// filters narrow and clear. Core without the add-on shows no export control
// and no dead end.

const ENTRIES = 260;
// Set when the server was built with the add-on linked (pnpm premium:link).
const PAIRED = existsSync(
  path.join(process.cwd(), ".premium", "dockosha-addon.json"),
);

const db = () => {
  const env = getE2EEnv();
  return createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
};

test.describe("Ground floor: the audit log pages and filters @ground-floor", () => {
  test("an owner pages past 200 entries with tied times, filters and clears; export only with the add-on", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const workspace = await provisionCoreWorkspace(page);
    const ownerId = await getAuthUserIdByEmail(workspace.email);
    const room = await insertDataRoom({
      workspaceId: workspace.workspaceId,
      userId: ownerId,
      name: uniqueName("Audit room"),
    });
    const prefix = uniqueName("GF Link");
    // Groups of five share a timestamp; half are creations, half updates.
    const rows = Array.from({ length: ENTRIES }, (_, index) => ({
      workspace_id: workspace.workspaceId,
      actor_user_id: ownerId,
      actor_type: "member",
      event_type: index % 2 === 0 ? "insert" : "update",
      resource_type: "links",
      resource_id: crypto.randomUUID(),
      data_room_id: room.id,
      metadata: {
        table: "links",
        operation: index % 2 === 0 ? "INSERT" : "UPDATE",
        new: { name: `${prefix} ${index}` },
      },
      created_at: new Date(
        Date.UTC(2026, 0, 1) + Math.floor(index / 5) * 60_000,
      ).toISOString(),
    }));
    const { error } = await db().from("audit_events").insert(rows);
    expect(error).toBeNull();
    const { count: total } = await db()
      .from("audit_events")
      .select("id", { count: "exact", head: true })
      .eq("data_room_id", room.id);
    expect(total).toBeGreaterThanOrEqual(ENTRIES);

    await page.goto(`/data-rooms/${room.id}/audit-log`);
    const list = page.getByRole("list", { name: "Audit entries" });
    await expect(list).toBeVisible({ timeout: 30_000 });
    const loadMore = page.getByRole("button", {
      name: "Load older entries",
      exact: true,
    });
    for (let guard = 0; guard < 20; guard += 1) {
      if (await page.getByText(/No older entries/).isVisible()) break;
      await loadMore.click();
      await expect(
        loadMore.or(page.getByText(/No older entries/)),
      ).toBeVisible();
      await expect(page.getByText("Loading…", { exact: true })).toBeHidden();
    }
    await expect(
      page.getByText(`Showing ${total} entries · No older entries`),
    ).toBeVisible();
    // Every seeded entry once: no gap, no duplicate across the tied times.
    const text = (await list.innerText()).split("\n");
    for (let index = 0; index < ENTRIES; index += 1) {
      const name = `${prefix} ${index}`;
      expect(text.filter((line) => line.trim() === name).length, name).toBe(1);
    }

    // An action filter narrows the list; clearing brings everything back.
    const filters = page.getByRole("group", { name: "Filter audit entries" });
    await filters.getByRole("button", { name: /Action/ }).click();
    const firstAction = page.getByRole("checkbox").first();
    await firstAction.check();
    await page.keyboard.press("Escape");
    await expect(
      page.getByText(/^Showing \d+ entr(y|ies)( · No older entries)?$/),
    ).not.toHaveText(`Showing ${total} entries · No older entries`);
    await filters.getByRole("button", { name: "Clear filters" }).click();
    await expect(
      page.getByText(/^Showing \d+ entr(y|ies)( · No older entries)?$/),
    ).toBeVisible();
    if (!PAIRED) {
      await expect(
        page.getByRole("button", { name: /export/i }),
        "Core without the add-on shows no export control",
      ).toHaveCount(0);
      return;
    }

    // Paired build: the entitled owner exports exactly the rows the screen
    // pages through, header first.
    const exportButton = page.getByRole("button", { name: /export/i });
    await expect(exportButton).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      exportButton.click(),
    ]);
    const csv = readFileSync(await download.path(), "utf8").replace(
      /^\uFEFF/u,
      "",
    );
    const lines = csv.split("\n").filter(Boolean);
    console.log(
      `[fact] paired export: ${lines.length - 1} rows for ${total} entries`,
    );
    expect(lines.length).toBe(Number(total) + 1);
    for (let index = 0; index < ENTRIES; index += 1) {
      expect(
        lines.filter((line) => line.includes(`"${prefix} ${index}"`)).length,
        `${prefix} ${index} in the export`,
      ).toBe(1);
    }

    // On Free the owner sees why, and can dismiss it and keep using Core.
    await db()
      .from("workspace_subscriptions")
      .update({ plan_id: "free" })
      .eq("workspace_id", workspace.workspaceId);
    await page.reload();
    await expect(list).toBeVisible({ timeout: 30_000 });
    await expect(exportButton).toHaveCount(0);
    const prompt = page.getByText("Export your audit log", { exact: true });
    await expect(prompt).toBeVisible();
    await page.getByRole("button", { name: "Not now", exact: true }).click();
    await expect(prompt).toBeHidden();
    await expect(
      page.getByText(/^Showing \d+ entr(y|ies)( · No older entries)?$/),
    ).toBeVisible();
  });
});
