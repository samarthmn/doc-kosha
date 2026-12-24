import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  DocumentDeletionConflictError,
  VersioningPreMutationConflictError,
  runVersioningPreMutation,
  throwVersioningRepositoryError,
} from "@/modules/document-versioning/server/errors";

const routeSource = readFileSync(
  new URL(
    "../../src/app/api/documents/versioning/replace/route.ts",
    import.meta.url,
  ),
  "utf8",
);
const serviceSource = readFileSync(
  new URL(
    "../../src/modules/document-versioning/server/service.ts",
    import.meta.url,
  ),
  "utf8",
);

test("preserves the database deletion-fence error", () => {
  assert.throws(
    () =>
      throwVersioningRepositoryError(
        { code: "P0006", message: "resource is claimed for deletion" },
        "fallback",
      ),
    DocumentDeletionConflictError,
  );
  assert.throws(
    () =>
      throwVersioningRepositoryError(
        { code: "XX000", message: "database unavailable" },
        "fallback",
      ),
    /database unavailable/,
  );
});

test("marks only pre-upload-pointer deletion conflicts as cleanup-safe", async () => {
  await assert.rejects(
    runVersioningPreMutation(async () => {
      throw new DocumentDeletionConflictError();
    }),
    VersioningPreMutationConflictError,
  );
  await assert.rejects(
    runVersioningPreMutation(async () => {
      throw new Error("unknown commit outcome");
    }),
    /unknown commit outcome/,
  );
});

test("replacement route maps cleanup-safe deletion conflicts to 409", () => {
  assert.match(routeSource, /VersioningPreMutationConflictError/);
  assert.match(routeSource, /DOCUMENT_DELETION_IN_PROGRESS/);
  assert.match(routeSource, /status: 409/);
});

test("replacement wraps only operations before the uploaded pointer commits", () => {
  const start = serviceSource.indexOf("export const replaceWithVersioning");
  const end = serviceSource.indexOf("export const getVersionHistory", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const replacementSource = serviceSource.slice(start, end);

  // Cleanup, the zero-retention update, the shared replace, and the archive in
  // each ordering (guarded and unguarded, DK-82 F5).
  assert.equal(replacementSource.match(/runVersioningPreMutation/g)?.length, 5);
  assert.match(
    replacementSource,
    /runVersioningPreMutation\(\(\) =>\s*cleanupExpiredPrunedMetadata/,
  );
  assert.match(
    replacementSource,
    /runVersioningPreMutation\(\(\) =>\s*insertArchivedVersion/,
  );

  // Guarded replace (F5): the pointer commits first. The archive made after it
  // must never surface the pre-mutation conflict: it runs inside a try whose
  // catch records no archive and does not rethrow.
  const guardedStart = replacementSource.indexOf(
    "updatedDocument = await replaceCurrent();",
  );
  const guardedEnd = replacementSource.indexOf("} else {", guardedStart);
  assert.notEqual(guardedStart, -1);
  assert.notEqual(guardedEnd, -1);
  const afterGuardedCommit = replacementSource.slice(guardedStart, guardedEnd);
  assert.match(
    afterGuardedCommit,
    /try \{\s*createdVersion = await runVersioningPreMutation\(\(\) =>\s*insertArchivedVersion\(document\),?\s*\);\s*\} catch \(\w+\) \{/,
  );
  const guardedCatch = afterGuardedCommit.slice(
    afterGuardedCommit.indexOf("} catch ("),
  );
  assert.match(guardedCatch, /createdVersion = null;/);
  assert.doesNotMatch(guardedCatch, /\bthrow\b/);
  assert.equal(
    afterGuardedCommit.match(/runVersioningPreMutation/g)?.length,
    1,
  );

  // Unguarded replace: the archive still comes before the pointer commits.
  const unguarded = replacementSource.slice(guardedEnd);
  assert.ok(
    unguarded.indexOf("insertArchivedVersion(document)") <
      unguarded.indexOf("updatedDocument = await replaceCurrent();"),
  );

  const postPointerStart = replacementSource.indexOf(
    "const currentVersions = await listAvailableVersionsForDocument",
  );
  assert.notEqual(postPointerStart, -1);
  const postPointerSource = replacementSource.slice(postPointerStart);
  assert.match(postPointerSource, /await updateVersionStates/);
  assert.doesNotMatch(postPointerSource, /runVersioningPreMutation/);
  assert.doesNotMatch(routeSource, /DocumentDeletionConflictError/);
});
