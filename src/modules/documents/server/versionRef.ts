import { createHash } from "node:crypto";

// The reference of a document's current file (Pre-AI plan, "Version
// reference"). The current version of a document has no id of its own:
// `document_versions` holds only previous versions. A replacement and a
// redaction-replace both write a new `storage_path`, so a hash of the
// workspace, the document and that path changes exactly when the current
// file does.
//
// `dv_` and the first 32 hex characters of
// sha256(`${workspaceId}:${documentId}:${storagePath}`). It never reveals
// the storage path. Derived data (page text, page images) is valid only
// while the document exists, its current `versionRef` equals the stored one
// and the caller still has access.
//
// Item 18 (version and content lifecycles) owns this file. It is the one
// source of the rule: the document, room tree and room inventory services,
// the permitted rendition, derived content and redaction suggestions all call
// `computeVersionRef`. The same rule in SQL is
// `public.document_version_ref(workspace_id, document_id, storage_path)`
// (20261222100600_document_derived_content.sql); the two must stay equal.

export const VERSION_REF_PATTERN = /^dv_[0-9a-f]{32}$/;

export type VersionRef = string;

export type VersionRefSource = {
  workspaceId: string;
  documentId: string;
  /** The document's current `storage_path` (its original file). */
  storagePath: string;
};

export const computeVersionRef = ({
  workspaceId,
  documentId,
  storagePath,
}: VersionRefSource): VersionRef => {
  const digest = createHash("sha256")
    .update(
      `${workspaceId.toLowerCase()}:${documentId.toLowerCase()}:${storagePath}`,
      "utf8",
    )
    .digest("hex");
  return `dv_${digest.slice(0, 32)}`;
};

export const isVersionRef = (value: unknown): value is VersionRef =>
  typeof value === "string" && VERSION_REF_PATTERN.test(value);
