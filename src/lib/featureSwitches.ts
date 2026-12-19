import "server-only";

import { serverEnv } from "@/lib/env";

/**
 * Server-only off switches for the paths changed in Sprint 3. Each switch keeps
 * the previous path available for one release. An unset or unknown value
 * always means the default, so a typo never weakens or breaks a path.
 * Rollback must keep access restrictions: the legacy paths enforce them too.
 */

export const PUBLIC_LINK_ACCESS_DECISION_MODES = ["shared", "legacy"] as const;
export type PublicLinkAccessDecisionMode =
  (typeof PUBLIC_LINK_ACCESS_DECISION_MODES)[number];
export const DEFAULT_PUBLIC_LINK_ACCESS_DECISION_MODE: PublicLinkAccessDecisionMode =
  "shared";

export const UPLOAD_FINISH_MODES = ["server", "client"] as const;
export type UploadFinishMode = (typeof UPLOAD_FINISH_MODES)[number];
export const DEFAULT_UPLOAD_FINISH_MODE: UploadFinishMode = "server";

export const BACKGROUND_JOBS_MODES = ["on", "off"] as const;
export type BackgroundJobsMode = (typeof BACKGROUND_JOBS_MODES)[number];
export const DEFAULT_BACKGROUND_JOBS_MODE: BackgroundJobsMode = "on";

const pickMode = <T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T => {
  const normalized = value?.trim().toLowerCase();
  return normalized && (allowed as readonly string[]).includes(normalized)
    ? (normalized as T)
    : fallback;
};

/**
 * `PUBLIC_LINK_ACCESS_DECISION`: `shared` (default) runs every public-link
 * operation through the shared access decision; `legacy` runs each route's
 * previous checks.
 */
export const publicLinkAccessDecisionMode = (): PublicLinkAccessDecisionMode =>
  pickMode(
    serverEnv.PUBLIC_LINK_ACCESS_DECISION,
    PUBLIC_LINK_ACCESS_DECISION_MODES,
    DEFAULT_PUBLIC_LINK_ACCESS_DECISION_MODE,
  );

export const usesSharedPublicLinkAccessDecision = (): boolean =>
  publicLinkAccessDecisionMode() === "shared";

/**
 * `UPLOAD_FINISH_MODE`: `server` (default) lets the server verify and record
 * finished uploads; `client` keeps the previous browser path.
 */
export const uploadFinishMode = (): UploadFinishMode =>
  pickMode(
    serverEnv.UPLOAD_FINISH_MODE,
    UPLOAD_FINISH_MODES,
    DEFAULT_UPLOAD_FINISH_MODE,
  );

export const usesServerUploadFinish = (): boolean =>
  uploadFinishMode() === "server";

/**
 * `BACKGROUND_JOBS`: `on` (default) enables conversion retries and background
 * room ZIPs; `off` means no retries and no background ZIP, as before.
 */
export const backgroundJobsMode = (): BackgroundJobsMode =>
  pickMode(
    serverEnv.BACKGROUND_JOBS,
    BACKGROUND_JOBS_MODES,
    DEFAULT_BACKGROUND_JOBS_MODE,
  );

export const backgroundJobsEnabled = (): boolean =>
  backgroundJobsMode() === "on";

/**
 * `STAGING_JOB_OPERATORS`: the emails or user ids allowed to use the job time
 * controls on staging. Entries are trimmed and lower-cased; empty entries are
 * dropped. The caller still checks that the deployment is staging.
 */
export const stagingJobOperators = (): readonly string[] =>
  (serverEnv.STAGING_JOB_OPERATORS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
