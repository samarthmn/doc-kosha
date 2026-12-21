import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { isLinkAllowlistAccessDenied } from "@/server/linkAllowlist";

// Sprint 3 moved the comment gates out of service.ts: the legacy gates are in
// legacyAccess.ts, the shared ones in the public-link access decision.
const legacyCommentAccessSource = readFileSync(
  new URL("../../src/modules/comments/server/legacyAccess.ts", import.meta.url),
  "utf8",
);
const sharedAccessSource = readFileSync(
  new URL(
    "../../src/modules/public-links/server/accessViewerOperations.ts",
    import.meta.url,
  ),
  "utf8",
);
const sharedCommentGates = sharedAccessSource.slice(
  sharedAccessSource.indexOf("const commentGates"),
  sharedAccessSource.indexOf("export const COMMENT_GATES"),
);

test("comment access denies blocklisted and non-allowlisted viewers", () => {
  assert.equal(
    isLinkAllowlistAccessDenied({
      isActive: true,
      emailBlocked: true,
      emailAllowed: true,
    }),
    true,
  );
  assert.equal(
    isLinkAllowlistAccessDenied({
      isActive: true,
      emailBlocked: false,
      emailAllowed: false,
    }),
    true,
  );
  assert.match(
    legacyCommentAccessSource,
    /isLinkAllowlistAccessDenied\(allowlistStatus\)[\s\S]*EMAIL_NOT_ALLOWED/,
  );
  assert.match(
    sharedCommentGates,
    /isLinkAllowlistAccessDenied\(allowlist\)[\s\S]*EMAIL_NOT_ALLOWED/,
  );
});
