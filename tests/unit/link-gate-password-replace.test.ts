import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyLinkGateChange,
  type LinkGateState,
} from "@/modules/public-links/linkSettings";

// Pre-AI items 3 and 11 (DK-82 B3): a caller without links:gates must not
// open a password-protected link to itself by setting a password it knows.

const gates = (overrides: Partial<LinkGateState> = {}): LinkGateState => ({
  hasPassword: false,
  emailVerification: false,
  ndaGate: false,
  collectEmailForAnalytics: false,
  expiresAt: null,
  openOnce: false,
  canDownload: false,
  applyWatermark: false,
  dynamicWatermarkEmail: false,
  dynamicWatermarkIp: false,
  dynamicWatermarkDatetime: false,
  screenshotProtection: false,
  ...overrides,
});

test("replacing an existing link password weakens the link", () => {
  assert.deepEqual(
    classifyLinkGateChange(
      gates({ hasPassword: true }),
      gates({ hasPassword: true }),
      { setsPassword: true },
    ),
    ["password_replaced"],
  );
});

test("removing a link password weakens the link, and is named once", () => {
  assert.deepEqual(
    classifyLinkGateChange(gates({ hasPassword: true }), gates(), {
      setsPassword: false,
    }),
    ["password_removed"],
  );
});

test("adding a password to a link without one never weakens it", () => {
  assert.deepEqual(
    classifyLinkGateChange(gates(), gates({ hasPassword: true }), {
      setsPassword: true,
    }),
    [],
  );
});

test("an update that leaves the password alone does not count as a replacement", () => {
  assert.deepEqual(
    classifyLinkGateChange(
      gates({ hasPassword: true }),
      gates({ hasPassword: true }),
    ),
    [],
  );
});
