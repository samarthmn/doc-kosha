import "server-only";

import { serverEnv } from "@/lib/env";

/**
 * Server-only switches: off switches that keep a changed path's previous
 * behaviour available for one release, and the paid feature switches. An unset
 * or unknown value always means the default, so a typo never weakens or breaks
 * a path, and never turns on a feature that is off by default. Rollback must
 * keep access restrictions: the legacy paths enforce them too.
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

export const OTP_LINK_AVAILABILITY_MODES = ["refuse", "allow"] as const;
export type OtpLinkAvailabilityMode =
  (typeof OTP_LINK_AVAILABILITY_MODES)[number];
export const DEFAULT_OTP_LINK_AVAILABILITY_MODE: OtpLinkAvailabilityMode =
  "refuse";

export const NDA_PASSWORD_ORDER_MODES = [
  "password_first",
  "nda_first",
] as const;
export type NdaPasswordOrderMode = (typeof NDA_PASSWORD_ORDER_MODES)[number];
export const DEFAULT_NDA_PASSWORD_ORDER_MODE: NdaPasswordOrderMode =
  "password_first";

export const REST_API_MODES = ["on", "off"] as const;
export type RestApiMode = (typeof REST_API_MODES)[number];
export const DEFAULT_REST_API_MODE: RestApiMode = "on";

export const MCP_ACCESS_MODES = ["off", "named", "on"] as const;
export type McpAccessMode = (typeof MCP_ACCESS_MODES)[number];
export const DEFAULT_MCP_ACCESS_MODE: McpAccessMode = "off";

export const AI_PROCESSING_MODES = ["off", "named", "on"] as const;
export type AiProcessingMode = (typeof AI_PROCESSING_MODES)[number];
export const DEFAULT_AI_PROCESSING_MODE: AiProcessingMode = "off";

export const BILLING_PERIOD_DATES_MODES = ["on", "off"] as const;
export type BillingPeriodDatesMode =
  (typeof BILLING_PERIOD_DATES_MODES)[number];
export const DEFAULT_BILLING_PERIOD_DATES_MODE: BillingPeriodDatesMode = "on";

export const MEMBER_ACCESS_WRITES_MODES = ["session", "service"] as const;
export type MemberAccessWritesMode =
  (typeof MEMBER_ACCESS_WRITES_MODES)[number];
export const DEFAULT_MEMBER_ACCESS_WRITES_MODE: MemberAccessWritesMode =
  "session";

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
 * `OTP_LINK_AVAILABILITY`: `refuse` (default) refuses email code requests (send
 * and verify) on a revoked or expired link, on both access paths; `allow`
 * keeps the previous behaviour, where such a link still sends a code.
 */
export const otpLinkAvailabilityMode = (): OtpLinkAvailabilityMode =>
  pickMode(
    serverEnv.OTP_LINK_AVAILABILITY,
    OTP_LINK_AVAILABILITY_MODES,
    DEFAULT_OTP_LINK_AVAILABILITY_MODE,
  );

export const otpRefusesUnavailableLinks = (): boolean =>
  otpLinkAvailabilityMode() === "refuse";

/**
 * `NDA_PASSWORD_ORDER`: on a document link with both a password and an NDA,
 * `password_first` (default) asks for the email code, then the password, then
 * the signature, and the signing endpoint requires the password too, on both
 * access paths; `nda_first` keeps the previous order (email code, signature,
 * password). Other links never change.
 */
export const ndaPasswordOrderMode = (): NdaPasswordOrderMode =>
  pickMode(
    serverEnv.NDA_PASSWORD_ORDER,
    NDA_PASSWORD_ORDER_MODES,
    DEFAULT_NDA_PASSWORD_ORDER_MODE,
  );

export const usesPasswordBeforeNda = (): boolean =>
  ndaPasswordOrderMode() === "password_first";

/**
 * `REST_API`: `on` (default) lets eligible workspaces use the paid REST API
 * when its add-on is installed; `off` refuses every REST API request for every
 * workspace, existing keys included.
 */
export const restApiMode = (): RestApiMode =>
  pickMode(serverEnv.REST_API, REST_API_MODES, DEFAULT_REST_API_MODE);

export const restApiEnabled = (): boolean => restApiMode() === "on";

const WORKSPACE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The last list that was reported as malformed, so one mistake is logged once
// per process and not on every request.
let reportedNamedWorkspaces: string | null = null;

/**
 * `AI_NAMED_WORKSPACES`: the workspaces for which a switch set to `named` is
 * on. Ids are separated by commas or white space. An entry that is not a whole
 * workspace id names nobody and leaves the other entries as they are; there is
 * no wildcard, and an empty list names nobody. Server-only: the list is never
 * part of an answer.
 */
const isNamedWorkspace = (workspaceId: string | null | undefined): boolean => {
  const wanted = workspaceId?.toLowerCase();
  if (!wanted || !WORKSPACE_ID_PATTERN.test(wanted)) return false;

  const raw = serverEnv.AI_NAMED_WORKSPACES ?? "";
  const entries = raw
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((entry) => entry.length > 0);
  const ids = entries.filter((entry) => WORKSPACE_ID_PATTERN.test(entry));
  if (ids.length < entries.length && reportedNamedWorkspaces !== raw) {
    reportedNamedWorkspaces = raw;
    console.warn(
      `[feature] AI_NAMED_WORKSPACES: ${entries.length - ids.length} of ${entries.length} entries are not workspace ids and are ignored`,
    );
  }
  return ids.includes(wanted);
};

/**
 * `MCP_ACCESS`: `off` (default) refuses MCP access for every workspace;
 * `named` allows it only for the workspaces in `AI_NAMED_WORKSPACES`; `on`
 * allows it for every workspace. The workspace must also be eligible and the
 * add-on installed.
 */
export const mcpAccessMode = (): McpAccessMode =>
  pickMode(serverEnv.MCP_ACCESS, MCP_ACCESS_MODES, DEFAULT_MCP_ACCESS_MODE);

/** On for everyone. False for `named`. */
export const mcpAccessOpenToEveryone = (): boolean => mcpAccessMode() === "on";

/** On for this workspace. Without a workspace id, only `on` counts. */
export const mcpAccessEnabledFor = (
  workspaceId: string | null | undefined,
): boolean =>
  mcpAccessOpenToEveryone() ||
  (mcpAccessMode() === "named" && isNamedWorkspace(workspaceId));

/**
 * `AI_PROCESSING`: `off` (default) refuses AI document processing for every
 * workspace; `named` allows it only for the workspaces in
 * `AI_NAMED_WORKSPACES`; `on` allows it for every workspace. The workspace
 * must also be eligible and the add-on installed. It does not affect the REST
 * API.
 */
export const aiProcessingMode = (): AiProcessingMode =>
  pickMode(
    serverEnv.AI_PROCESSING,
    AI_PROCESSING_MODES,
    DEFAULT_AI_PROCESSING_MODE,
  );

/** On for everyone. False for `named`. */
export const aiProcessingOpenToEveryone = (): boolean =>
  aiProcessingMode() === "on";

/** On for this workspace. Without a workspace id, only `on` counts. */
export const aiProcessingEnabledFor = (
  workspaceId: string | null | undefined,
): boolean =>
  aiProcessingOpenToEveryone() ||
  (aiProcessingMode() === "named" && isNamedWorkspace(workspaceId));

/**
 * `BILLING_PERIOD_DATES`: `on` (default) reads and stores the billing period
 * of each paid subscription; `off` keeps the previous handling of the period.
 */
export const billingPeriodDatesMode = (): BillingPeriodDatesMode =>
  pickMode(
    serverEnv.BILLING_PERIOD_DATES,
    BILLING_PERIOD_DATES_MODES,
    DEFAULT_BILLING_PERIOD_DATES_MODE,
  );

export const usesBillingPeriodDates = (): boolean =>
  billingPeriodDatesMode() === "on";

/**
 * `MEMBER_ACCESS_WRITES`: `session` (default) writes changes to a member's
 * access with the session of the person who makes them, so the audit log names
 * that person; `service` keeps the previous writes with the service client.
 */
export const memberAccessWritesMode = (): MemberAccessWritesMode =>
  pickMode(
    serverEnv.MEMBER_ACCESS_WRITES,
    MEMBER_ACCESS_WRITES_MODES,
    DEFAULT_MEMBER_ACCESS_WRITES_MODE,
  );

export const usesSessionForMemberAccessWrites = (): boolean =>
  memberAccessWritesMode() === "session";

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
