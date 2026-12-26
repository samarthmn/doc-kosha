import type { SupabaseClient } from "@supabase/supabase-js";
import {
  BRANDING_ASSETS_BUCKET_NAME,
  CONVERTED_STORAGE_BUCKET_NAME,
  DATA_ROOM_CONVERTED_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
} from "@/lib/constants";
import type { Database } from "@/types/generated/supabase";
import type { LogicalBucket } from "./r2Keys";

type MemberFileAccess = "allowed" | "denied" | "unavailable";

type FileLookup = {
  data: Array<{ id: string }> | null;
  error: { message: string } | null;
};

const TESTIMONIAL_PATH = /^workspaces\/[^/]+\/testimonials\/([^/]+)\//;

/**
 * Whether a signed-in member of the workspace may read a stored file, decided
 * by what the file belongs to:
 *
 * - branding files (logos, watermark images): every member; a testimonial
 *   headshot: the member who uploaded it;
 * - a document's current file or converted copy: whoever may open the document;
 * - the file or converted copy of a kept version: the same;
 * - a signed NDA: whoever may open the document or room it was signed for.
 *
 * `supabase` must be the member's own session. Row-level security applies the
 * rule: a row it returns is one the member may open. A path no such row names
 * is denied, whatever it looks like.
 */
export const resolveMemberFileAccess = async (params: {
  supabase: SupabaseClient<Database>;
  userId: string;
  workspaceId: string;
  logicalBucket: LogicalBucket;
  /** Normalized, and already known to lie inside the workspace. */
  path: string;
}): Promise<MemberFileAccess> => {
  const { supabase, userId, workspaceId, logicalBucket, path } = params;

  if (logicalBucket === BRANDING_ASSETS_BUCKET_NAME) {
    const uploadedBy = TESTIMONIAL_PATH.exec(path)?.[1];
    return !uploadedBy || uploadedBy === userId ? "allowed" : "denied";
  }

  const pathColumn =
    logicalBucket === CONVERTED_STORAGE_BUCKET_NAME ||
    logicalBucket === DATA_ROOM_CONVERTED_BUCKET_NAME
      ? "converted_storage_path"
      : "storage_path";

  // One after the other: nearly every request is for a current file.
  const lookups: Array<() => PromiseLike<FileLookup>> = [
    () =>
      supabase
        .from("documents")
        .select("id")
        .eq("workspace_id", workspaceId)
        .eq(pathColumn, path)
        .limit(1),
    () =>
      supabase
        .from("document_versions")
        .select("id")
        .eq("workspace_id", workspaceId)
        .eq(pathColumn, path)
        .eq("state", "available")
        .limit(1),
  ];
  if (logicalBucket === STORAGE_BUCKET_NAME) {
    lookups.push(() =>
      supabase
        .from("nda_signatures")
        .select("id")
        .eq("workspace_id", workspaceId)
        .eq("signed_pdf_path", path)
        .limit(1),
    );
  }

  for (const lookup of lookups) {
    const { data, error } = await lookup();
    if (error) {
      console.error("[member-file-access] lookup failed", {
        workspaceId,
        logicalBucket,
        error,
      });
      return "unavailable";
    }
    if (data && data.length > 0) return "allowed";
  }
  return "denied";
};
