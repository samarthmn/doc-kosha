import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { auditActionsForScope } from "../../src/components/analytics/auditLogFilters";
import {
  hasSwitchedSettingsTab,
  visibleSettingsTabEntries,
} from "../../src/extensions/settingsTabs";
import { auditActionLabel } from "../../src/lib/auditActions";

const read = (file: string): string =>
  readFileSync(path.join(process.cwd(), file), "utf8");

test("the audit log names and filters file changes and room changes", () => {
  assert.equal(auditActionLabel("document.redacted"), "Redacted document");
  assert.equal(
    auditActionLabel("document.restored"),
    "Restored document version",
  );
  assert.equal(auditActionLabel("document.replaced"), "Replaced document file");
  assert.equal(auditActionLabel("data_room.updated"), "Updated data room");

  const documentActions = auditActionsForScope({
    kind: "document",
    documentId: "d",
    dataRoomId: null,
  });
  const roomActions = auditActionsForScope({
    kind: "data_room",
    dataRoomId: "r",
  });
  for (const action of [
    "document.replaced",
    "document.redacted",
    "document.restored",
  ] as const) {
    assert.ok(documentActions.includes(action), `document log: ${action}`);
    assert.ok(roomActions.includes(action), `room log: ${action}`);
  }
  assert.ok(roomActions.includes("data_room.updated"));
  assert.ok(!documentActions.includes("data_room.updated"));
});

test("a restore is recorded as a restore, not as a replacement", () => {
  assert.match(
    read("src/app/api/documents/versioning/restore/route.ts"),
    /kind: "restored"/,
  );
  assert.match(
    read("src/modules/documents/server/documentLifecycle.ts"),
    /await recordFileChangeAudit\(change\);/,
  );
});

test("Restore asks first and warns that redacted content comes back", () => {
  const source = read(
    "src/components/documents/internal/DocumentVersionHistory.tsx",
  );
  assert.match(source, /onClick=\{\(\) => setRestoreItem\(item\)\}/);
  assert.match(source, /Restore this version\?/);
  assert.match(source, /content becomes visible again/);
  assert.equal(source.match(/void handleRestore\(/g)?.length, 1);
});

test("a settings tab that waits for a switch shows only once it is on", () => {
  const component = () => null;
  const keys = { id: "api-keys", label: "API keys", component };
  const credits = {
    id: "ai-credits",
    label: "AI credits",
    component,
    hiddenUntilEnabled: "ai_processing",
  };
  const ids = (enabled: string[]) =>
    visibleSettingsTabEntries([keys, credits], {
      installed: enabled,
      allowed: [],
    }).map(({ id }) => id);

  assert.deepEqual(ids([]), ["api-keys"]);
  assert.deepEqual(ids(["rest_api"]), ["api-keys"]);
  assert.deepEqual(ids(["ai_processing"]), ["api-keys", "ai-credits"]);
  assert.equal(hasSwitchedSettingsTab([keys]), false);
  assert.equal(hasSwitchedSettingsTab([keys, credits]), true);
});
