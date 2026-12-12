import { TrackerEvent, TrackerResourceType } from "./publicTracker";

export enum PublicSubmissionKind {
  Event = "event",
  Feedback = "feedback",
}

export interface PublicEventSubmission {
  kind: PublicSubmissionKind.Event;
  linkId: string;
  resourceId: string;
  resourceType?: TrackerResourceType;
  workspaceId?: string;
  documentId?: string | null;
  event: TrackerEvent;
  sessionId?: string | null;
  pageNumber?: number | null;
  sectionOffset?: number | null;
  durationMs?: number | null;
}

export interface PublicFeedbackSubmission {
  kind: PublicSubmissionKind.Feedback;
  linkId: string;
  resourceId: string;
  resourceType?: TrackerResourceType;
  workspaceId?: string;
  submission: unknown;
}

export type PublicSubmissionRequest =
  PublicEventSubmission | PublicFeedbackSubmission;
