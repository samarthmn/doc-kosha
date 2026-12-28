import "server-only";

import { pickMode } from "@/lib/changedPathSwitches";
import { serverEnv } from "@/lib/env";

/**
 * Server-only switches: off switches that keep a changed path's previous
 * behaviour available for one release, and the paid feature switches. An unset
 * or unknown value always means the default, so a typo never weakens or breaks
 * a path, and never turns on a feature that is off by default. Rollback must
 * keep access restrictions: the legacy paths enforce them too. Two more off
 * switches are in `changedPathSwitches.ts`.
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

export const MCP_ACCESS_MODES = ["off", "on"] as const;
export type McpAccessMode = (typeof MCP_ACCESS_MODES)[number];
export const DEFAULT_MCP_ACCESS_MODE: McpAccessMode = "off";

export const AI_PROCESSING_MODES = ["off", "on"] as const;
export type AiProcessingMode = (typeof AI_PROCESSING_MODES)[number];
export const DEFAULT_AI_PROCESSING_MODE: AiProcessingMode = "off";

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

/**
 * `MCP_ACCESS`: `on` allows connected assistants for every eligible workspace
 * with the add-on installed; `off` (default) refuses them for every workspace.
 */
export const mcpAccessMode = (): McpAccessMode =>
  pickMode(serverEnv.MCP_ACCESS, MCP_ACCESS_MODES, DEFAULT_MCP_ACCESS_MODE);

export const mcpAccessEnabled = (): boolean => mcpAccessMode() === "on";

/**
 * `AI_PROCESSING`: `on` allows DocKosha AI for every eligible workspace with
 * the add-on installed; `off` (default) refuses it for every workspace. It does
 * not affect the REST API.
 */
export const aiProcessingMode = (): AiProcessingMode =>
  pickMode(
    serverEnv.AI_PROCESSING,
    AI_PROCESSING_MODES,
    DEFAULT_AI_PROCESSING_MODE,
  );

export const aiProcessingEnabled = (): boolean => aiProcessingMode() === "on";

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
