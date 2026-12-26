import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  type ListObjectsV2CommandOutput,
} from "@aws-sdk/client-s3";
import { z } from "zod";
import { deliverExtensionHook } from "@/extensions/server";
import {
  BRANDING_ASSETS_BUCKET_NAME,
  CONVERTED_STORAGE_BUCKET_NAME,
  DATA_ROOM_CONVERTED_BUCKET_NAME,
  DATA_ROOM_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
} from "@/lib/constants";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import type { JobHandler } from "@/server/jobs/types";
import { getR2Bucket, getR2Client } from "@/server/storage/r2Client";

/**
 * What is left to do once a workspace's rows are gone: remove its stored
 * files and tell the add-on. `delete_workspace_cascade` stores one
 * `workspace.cleanup` job in the transaction that deletes the rows, so a
 * server that stops in between forgets nothing, and a deletion that fails
 * leaves every file in place.
 */

/**
 * Logical bucket names → R2 key prefixes (mirrors BUCKET_TO_PREFIX in r2Keys.ts).
 * All workspace files live under a single R2 bucket; logical separation is by prefix.
 */
const LOGICAL_BUCKET_PREFIXES: Record<string, string> = {
  [STORAGE_BUCKET_NAME]: "documents",
  [CONVERTED_STORAGE_BUCKET_NAME]: "converted-documents",
  [BRANDING_ASSETS_BUCKET_NAME]: "branding",
  [DATA_ROOM_STORAGE_BUCKET_NAME]: "data-room",
  [DATA_ROOM_CONVERTED_BUCKET_NAME]: "converted-data-room",
};

type PurgeResult = {
  deleted: number;
  errors: string[];
  /** False when the time ran out before every folder was empty. */
  finished: boolean;
};

/**
 * Delete all R2 objects under every logical bucket prefix for the given workspace.
 * Uses ListObjectsV2 + DeleteObjects (max 1000 per call) against the native
 * R2/MinIO bucket, and stops at `deadlineAt`. Safe to repeat.
 */
const purgeR2WorkspaceObjects = async (
  workspaceId: string,
  deadlineAt: number,
): Promise<PurgeResult> => {
  const client = getR2Client();
  const bucket = getR2Bucket();
  const errors: string[] = [];
  let deleted = 0;

  for (const [logicalName, r2Prefix] of Object.entries(
    LOGICAL_BUCKET_PREFIXES,
  )) {
    const prefix = `${r2Prefix}/workspaces/${workspaceId}/`;
    let continuationToken: string | undefined;

    while (true) {
      if (Date.now() >= deadlineAt) return { deleted, errors, finished: false };

      // List errors break pagination — we can't advance without the response.
      let listResp: ListObjectsV2CommandOutput;
      try {
        listResp = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            MaxKeys: 1000,
            ContinuationToken: continuationToken,
          }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${logicalName} list: ${message}`);
        break;
      }

      const keys = (listResp.Contents ?? [])
        .map((obj) => obj.Key)
        .filter((k): k is string => typeof k === "string" && k.length > 0);

      if (keys.length > 0) {
        // Delete errors are recorded but do NOT break pagination — we continue
        // to attempt subsequent pages so we clean up as many objects as possible.
        try {
          const delResp = await client.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: {
                Objects: keys.map((Key) => ({ Key })),
                Quiet: true,
              },
            }),
          );

          const failedCount = (delResp.Errors ?? []).length;
          if (failedCount > 0) {
            errors.push(
              `${logicalName}: ${failedCount} objects were not deleted (${delResp.Errors?.[0]?.Code ?? "no code"})`,
            );
          }
          deleted += keys.length - failedCount;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          errors.push(`${logicalName} delete: ${message}`);
        }
      }

      if (!listResp.IsTruncated) break;
      if (!listResp.NextContinuationToken) {
        const message =
          "ListObjectsV2 response is truncated but missing NextContinuationToken; aborting pagination to avoid infinite loop.";
        console.warn("[workspace-cleanup] R2 pagination guard tripped", {
          workspaceId,
          logicalName,
          prefix,
        });
        errors.push(`${logicalName} list: ${message}`);
        break;
      }
      continuationToken = listResp.NextContinuationToken;
    }
  }

  return { deleted, errors, finished: true };
};

// The id becomes part of the storage prefixes that are emptied, so anything
// but a uuid is refused.
const payloadSchema = z.object({
  workspaceId: z
    .string()
    .regex(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      "Expected a uuid",
    )
    .transform((value) => value.toLowerCase()),
});

type WorkspaceCleanupProgress = { objectsDeleted: number; addonTold: boolean };

export const workspaceCleanupJobHandler: JobHandler<
  z.infer<typeof payloadSchema>,
  WorkspaceCleanupProgress
> = {
  type: "workspace.cleanup",
  payloadSchema,
  maxAttempts: 50,
  runStep: async ({ job, payload, progress, deadlineAt }) => {
    const { workspaceId } = payload;

    // The job exists only when the rows are gone. Should the workspace be
    // there after all, its files must stay.
    const { data: workspace, error } = await createSupabaseServiceClient()
      .from("workspaces")
      .select("id")
      .eq("id", workspaceId)
      .maybeSingle();
    if (error) throw error;
    if (workspace) return { kind: "fail", code: "workspace_exists" };

    const addonTold =
      progress?.addonTold === true ||
      (await deliverExtensionHook("workspace.deleted", {
        workspaceId,
        actor: { ...job.actor },
      }));

    const purge = await purgeR2WorkspaceObjects(workspaceId, deadlineAt);
    const objectsDeleted = (progress?.objectsDeleted ?? 0) + purge.deleted;

    if (purge.errors.length > 0) {
      console.error("[workspace-cleanup] R2 storage cleanup errors", {
        workspaceId,
        errors: purge.errors,
      });
      return { kind: "retry", code: "files_left" };
    }
    if (!purge.finished) {
      // Go on at once while files disappear; wait a little when none did.
      return purge.deleted > 0
        ? { kind: "continue", progress: { objectsDeleted, addonTold } }
        : { kind: "retry", code: "files_left" };
    }
    if (!addonTold) return { kind: "retry", code: "addon_not_told" };

    console.info("[workspace-cleanup] finished", {
      workspaceId,
      objectsDeleted,
    });
    return { kind: "done", progress: { objectsDeleted, addonTold } };
  },
};

const progressSchema = z.object({ objectsDeleted: z.number() });

/**
 * Runs the clean-up of one deleted workspace now. Whatever is left when
 * `budgetMs` is over is done by the next clean-up run. Never throws.
 */
export const runWorkspaceCleanupNow = async (
  jobId: string,
  budgetMs: number,
): Promise<{ finished: boolean; objectsDeleted: number }> => {
  // Loaded here: the job runner imports the handler above.
  const { processWorkspaceCleanupJobs } = await import("@/server/jobs");
  const result = await processWorkspaceCleanupJobs({ jobId, budgetMs });
  const progress = progressSchema.safeParse(result.progress);
  return {
    finished: result.succeeded > 0,
    objectsDeleted: progress.success ? progress.data.objectsDeleted : 0,
  };
};
