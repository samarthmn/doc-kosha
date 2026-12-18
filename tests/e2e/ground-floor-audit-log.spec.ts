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

    // With a filter applied the export holds exactly the filtered entries.
    await filters.getByRole("button", { name: /Action/ }).click();
    await page.getByRole("checkbox").first().check();
    await page.keyboard.press("Escape");
    const filteredSummary = page.getByText(
      /^Showing \d+ entr(y|ies) · No older entries$/,
    );
    for (let guard = 0; guard < 20; guard += 1) {
      if (await filteredSummary.isVisible()) break;
      if (await loadMore.isVisible()) await loadMore.click();
      await expect(page.getByText("Loading…", { exact: true })).toBeHidden();
    }
    const filteredCount = Number(
      ((await filteredSummary.innerText()).match(/\d+/) ?? ["NaN"])[0],
    );
    expect(filteredCount).toBeGreaterThan(0);
    expect(filteredCount).toBeLessThan(Number(total));
    const [filteredDownload] = await Promise.all([
      page.waitForEvent("download"),
      exportButton.click(),
    ]);
    const filteredLines = readFileSync(await filteredDownload.path(), "utf8")
      .replace(/^\uFEFF/u, "")
      .split("\n")
      .filter(Boolean);
    console.log(
      `[fact] filtered export: ${filteredLines.length - 1} rows for ${filteredCount} filtered entries`,
    );
    expect(filteredLines.length).toBe(filteredCount + 1);
    await filters.getByRole("button", { name: "Clear filters" }).click();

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
  // Tasks 4 and 5, paired build only: the browser follows the server for
  // every plan. Entitled owners (Essential, Plus, Max, an active Essential
  // trial) export with no prompt; Free and an ended trial see the reason,
  // "See plans" and "Not now"; a forged "entitled" answer in the browser
  // still gets no file.
  test("export follows the plan in the browser for every plan, and a forged answer gets no file", async ({
    page,
  }) => {
    test.skip(!PAIRED, "needs the add-on linked (pnpm premium:link)");
    test.setTimeout(240_000);
    const workspace = await provisionCoreWorkspace(page);
    const ownerId = await getAuthUserIdByEmail(workspace.email);
    const room = await insertDataRoom({
      workspaceId: workspace.workspaceId,
      userId: ownerId,
      name: uniqueName("Plan room"),
    });
    const day = 24 * 60 * 60 * 1000;
    const plans: {
      label: string;
      row: Record<string, unknown>;
      entitled: boolean;
    }[] = [
      {
        label: "Essential",
        row: { plan_id: "essential", status: "active" },
        entitled: true,
      },
      {
        label: "Plus",
        row: { plan_id: "plus", status: "active" },
        entitled: true,
      },
      {
        label: "Max",
        row: { plan_id: "max", status: "active" },
        entitled: true,
      },
      {
        label: "active Essential trial",
        row: {
          plan_id: "essential",
          status: "trialing",
          trial_started_at: new Date(Date.now() - day).toISOString(),
          trial_ends_at: new Date(Date.now() + 13 * day).toISOString(),
        },
        entitled: true,
      },
      {
        label: "Free",
        row: { plan_id: "free", status: "active" },
        entitled: false,
      },
      {
        label: "ended Essential trial",
        row: {
          plan_id: "essential",
          status: "trialing",
          trial_started_at: new Date(Date.now() - 15 * day).toISOString(),
          trial_ends_at: new Date(Date.now() - 60_000).toISOString(),
        },
        entitled: false,
      },
    ];
    const list = page.getByRole("list", { name: "Audit entries" });
    const exportButton = page.getByRole("button", { name: /export/i });
    const prompt = page.getByText("Export your audit log", { exact: true });
    for (const plan of plans) {
      const { error } = await db()
        .from("workspace_subscriptions")
        .update({
          trial_started_at: null,
          trial_ends_at: null,
          current_period_ends_at: new Date(Date.now() + 20 * day).toISOString(),
          ...plan.row,
        })
        .eq("workspace_id", workspace.workspaceId);
      expect(error).toBeNull();
      const features = page.waitForResponse((res) =>
        res.url().includes("/api/billing/features"),
      );
      await page.goto(`/data-rooms/${room.id}/audit-log`);
      const answer = (await (await features).json()) as {
        features: Record<string, { entitled: boolean }>;
      };
      const planDialog = page.getByRole("dialog", { name: "Manage Plan" });
      await expect(list.or(planDialog).first()).toBeVisible({
        timeout: 30_000,
      });
      expect(answer.features.audit_export.entitled, plan.label).toBe(
        plan.entitled,
      );
      if (await planDialog.isVisible()) {
        // An ended trial: the app asks the owner to choose a plan before
        // anything else (existing behaviour). The choice lists the export.
        console.log(
          `[fact] ${plan.label}: the owner must choose a plan first (Manage Plan dialog), before the audit log`,
        );
        expect(plan.entitled, plan.label).toBe(false);
        await expect(
          planDialog.getByText("Audit log export").first(),
        ).toBeVisible();
        continue;
      }
      if (plan.entitled) {
        await expect(exportButton, plan.label).toBeVisible();
        await expect(prompt, plan.label).toHaveCount(0);
        const [download] = await Promise.all([
          page.waitForEvent("download"),
          exportButton.click(),
        ]);
        const csv = readFileSync(await download.path(), "utf8");
        expect(
          csv.split("\n").filter(Boolean).length,
          plan.label,
        ).toBeGreaterThan(1);
      } else {
        await expect(exportButton, plan.label).toHaveCount(0);
        await expect(prompt, plan.label).toBeVisible();
        await expect(
          page.getByRole("link", { name: "See plans" }),
          plan.label,
        ).toHaveAttribute("href", "/settings?tab=subscription&planPicker=1");
      }
    }

    // The upgrade path leads to the plan picker.
    await db()
      .from("workspace_subscriptions")
      .update({ plan_id: "free", status: "active", trial_ends_at: null })
      .eq("workspace_id", workspace.workspaceId);
    await page.goto(`/data-rooms/${room.id}/audit-log`);
    await expect(list).toBeVisible({ timeout: 30_000 });
    await page.getByRole("link", { name: "See plans" }).click();
    await page.waitForURL(/planPicker=1/);
    await expect(page.getByRole("dialog", { name: "Manage Plan" })).toBeVisible(
      {
        timeout: 30_000,
      },
    );

    // A forged answer: the browser is told Free may export. The control
    // appears, but the server refuses and no file arrives.
    await db()
      .from("workspace_subscriptions")
      .update({ plan_id: "free", status: "active", trial_ends_at: null })
      .eq("workspace_id", workspace.workspaceId);
    await page.route("**/api/billing/features**", async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as {
        features: Record<string, { entitled: boolean }>;
      };
      for (const key of Object.keys(body.features)) {
        body.features[key].entitled = true;
      }
      await route.fulfill({ response: res, json: body });
    });
    await page.goto(`/data-rooms/${room.id}/audit-log`);
    await expect(list).toBeVisible({ timeout: 30_000 });
    await expect(exportButton).toBeVisible();
    let downloaded = false;
    page.on("download", () => {
      downloaded = true;
    });
    const refused = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" && res.url().includes("/api/x/"),
    );
    await exportButton.click();
    const refusal = await refused;
    console.log(
      `[fact] forged entitled answer on Free: export answered ${refusal.status()}`,
    );
    expect(refusal.status()).toBeGreaterThanOrEqual(400);
    await expect(
      page.getByRole("alert").or(page.getByRole("status")).first(),
    ).toBeVisible();
    expect(downloaded).toBe(false);
    await page.unroute("**/api/billing/features**");
  });
  // Task 13: entries made by a key, an agent, the system and an unknown
  // actor are shown as what they are, never as a member, on the screen and
  // (paired build) in the export.
  test("keys, agents, the system and unknown actors are named honestly on the screen and in the export", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const workspace = await provisionCoreWorkspace(page);
    const ownerId = await getAuthUserIdByEmail(workspace.email);
    const room = await insertDataRoom({
      workspaceId: workspace.workspaceId,
      userId: ownerId,
      name: uniqueName("Actor room"),
    });
    const tag = uniqueName("GF Actor").replace(/\s+/g, "-");
    const actors = [
      { type: "key", ref: `key:${tag}`, label: "API key" },
      { type: "agent", ref: `agent:${tag}`, label: "Agent" },
      { type: "system", ref: `system:${tag}`, label: "System" },
      { type: "unknown", ref: null, label: "Unknown actor" },
    ] as const;
    const { error } = await db()
      .from("audit_events")
      .insert(
        actors.map((actor, index) => ({
          workspace_id: workspace.workspaceId,
          actor_user_id: null,
          actor_type: actor.type,
          actor_ref: actor.ref,
          event_type: "update",
          resource_type: "links",
          resource_id: crypto.randomUUID(),
          data_room_id: room.id,
          metadata: {
            table: "links",
            operation: "UPDATE",
            new: { name: `${tag} entry ${index}` },
          },
          created_at: new Date(
            Date.UTC(2026, 0, 2) + index * 60_000,
          ).toISOString(),
        })) as never,
      );
    expect(error).toBeNull();

    await page.goto(`/data-rooms/${room.id}/audit-log`);
    const list = page.getByRole("list", { name: "Audit entries" });
    await expect(list).toBeVisible({ timeout: 30_000 });
    for (const [index, actor] of actors.entries()) {
      const item = list
        .getByRole("listitem")
        .filter({ hasText: `${tag} entry ${index}` });
      await expect(item, actor.type).toHaveCount(1);
      const text = await item.innerText();
      console.log(
        `[fact] ${actor.type} entry on screen: ${text.replace(/\s+/g, " ")}`,
      );
      if (actor.ref) {
        expect(text).toContain(actor.ref);
        expect(text.toLowerCase()).toContain(actor.label.toLowerCase());
      } else {
        expect(text).toContain(actor.label);
      }
      expect(text, "never shown as a member").not.toContain(workspace.email);
    }
    if (!PAIRED) return;

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: /export/i }).click(),
    ]);
    const lines = readFileSync(await download.path(), "utf8")
      .replace(/^\uFEFF/u, "")
      .split("\n")
      .filter(Boolean);
    console.log(`[fact] export header: ${lines[0]}`);
    for (const [index, actor] of actors.entries()) {
      const line = lines.find((row) => row.includes(`${tag} entry ${index}`));
      console.log(`[fact] ${actor.type} entry in export: ${line}`);
      expect(line, actor.type).toBeTruthy();
      if (actor.ref) expect(line).toContain(actor.ref);
      expect(line).not.toContain(workspace.email);
    }
  });
});
