import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import type {
  InputFor,
  PublicLinkAccessDecision,
  PublicLinkAccessDenied,
  PublicLinkGateName,
  PublicLinkOperation,
} from "./accessDecisionTypes";
import {
  CONTENT_GATES,
  decideDocumentContent,
  decideMergedDownload,
  decideRoomZip,
  decideWatermark,
  decideZipDownload,
  WATERMARK_GATES,
} from "./accessContentOperations";
import { decideResolve, RESOLVE_GATES } from "./accessResolveOperation";
import {
  COMMENT_GATES,
  decideComments,
  decideEvents,
  decideNdaSign,
  decideNdaStatus,
  decideOtp,
  EVENTS_GATES,
  NDA_SIGN_GATES,
  NDA_STATUS_GATES,
  OTP_GATES,
} from "./accessViewerOperations";

/**
 * The shared public-link access decision.
 *
 * One ordered gate list per operation, copied from each route's order before
 * Sprint 3, plus the room-status gate on every operation that returns bytes,
 * URLs or content (after the identity gates, before any resource lookup).
 * A route asks:
 *
 *   const decision = await decidePublicLinkAccess({ operation: "file", request, linkId, documentId, dataRoomId });
 *   if (!decision.allowed) return decision.response;
 *   // decision.link, decision.viewer, decision.document, decision.room
 *
 * Routes call it only when `usesSharedPublicLinkAccessDecision()` is true;
 * otherwise their `legacy.ts` gate code runs (with the same room-status gate).
 * The gate table is `testing-docs/public-route-gates.md`.
 */

export {
  PUBLIC_LINK_OPERATIONS,
  type AccessByOperation,
  type CommentOperation,
  type CommentsAccess,
  type DocumentContentAccess,
  type EventsAccess,
  type InputFor,
  type MergedDownloadAccess,
  type NdaGateReport,
  type NdaSignAccess,
  type NdaStatusAccess,
  type OtpAccess,
  type PublicEventsAccessContext,
  type PublicLinkAccessAllowed,
  type PublicLinkAccessDecision,
  type PublicLinkAccessDenied,
  type PublicLinkAccessInput,
  type PublicLinkDocumentRow,
  type PublicLinkGateName,
  type PublicLinkOperation,
  type PublicLinkRoomRow,
  type PublicLinkRow,
  type PublicLinkViewer,
  type ResolveAccess,
  type ResolveDocumentAccess,
  type ResolveRoomAccess,
  type ResolveRoomDocumentAccess,
  type RoomListDocument,
  type RoomListFolder,
  type RoomZipAccess,
  type WatermarkAccess,
  type ZipDownloadAccess,
} from "./accessDecisionTypes";
export {
  filterRoomLinkContent,
  isDocumentAllowedForRoomLink,
  loadRoomFolderTree,
  loadRoomLinkPermissions,
  type RoomDocumentRuleResult,
  type RoomLinkPermissions,
} from "./roomLinkDocuments";
export {
  documentBelongsToLink,
  loadRoomStatus,
  refuseUnavailableRoom,
  ROOM_DISABLED_CODE,
  ROOM_DISABLED_ERROR,
  ROOM_DISABLED_STATUS,
} from "./accessGates";

/**
 * A route's gate stage, on either path: what the route serves from, or the
 * route's own answer. `legacy.ts` beside each route holds the legacy stage.
 */
export type RouteGate<Input, Access> = (
  input: Input,
) => Promise<Response | Access>;

/** The decision as a gate-stage answer: the access, or the ready response. */
export const accessOrResponse = <Allowed extends { allowed: true }>(
  decision: Allowed | PublicLinkAccessDenied,
): Allowed | Response => (decision.allowed ? decision : decision.response);

const names = (gates: readonly { name: PublicLinkGateName }[]) =>
  gates.map((gate) => gate.name);

/**
 * Each operation's gates by name, in the order they run (`resolve` per kind
 * of request, `events` per resource type). Repeated names are one gate split
 * in two steps, e.g. the watermark route's cookie presence and validity.
 */
export const PUBLIC_LINK_GATE_ORDER = {
  resolve: {
    document: names(RESOLVE_GATES.document),
    data_room: names(RESOLVE_GATES.data_room),
    data_room_document: names(RESOLVE_GATES.data_room_document),
  },
  file: names(CONTENT_GATES.file),
  "signed-url": names(CONTENT_GATES["signed-url"]),
  download: names(CONTENT_GATES.download),
  "download-merged": names(CONTENT_GATES["download-merged"]),
  "download-zip": names(CONTENT_GATES["download-zip"]),
  watermark: names(WATERMARK_GATES),
  otp: names(OTP_GATES),
  "nda.status": names(NDA_STATUS_GATES),
  "nda.sign": names(NDA_SIGN_GATES),
  events: {
    document: names(EVENTS_GATES.document),
    data_room: names(EVENTS_GATES.data_room),
  },
  "comments.list": names(COMMENT_GATES),
  "comments.read": names(COMMENT_GATES),
  "comments.create": names(COMMENT_GATES),
  "comments.reply": names(COMMENT_GATES),
  "comments.resolve": names(COMMENT_GATES),
  "comments.delete": names(COMMENT_GATES),
  "room-zip.request": names(CONTENT_GATES["room-zip.request"]),
  "room-zip.status": names(CONTENT_GATES["room-zip.status"]),
  "room-zip.file": names(CONTENT_GATES["room-zip.file"]),
} satisfies Record<
  PublicLinkOperation,
  readonly PublicLinkGateName[] | Record<string, readonly PublicLinkGateName[]>
>;

/**
 * Runs the operation's gates in order. Allowed: what the operation needs
 * next (the link, the viewer, the room or document it reached). Denied: the
 * route's own answer in `response`, plus its status, code and error.
 */
export const decidePublicLinkAccess = async <Op extends PublicLinkOperation>(
  input: InputFor<Op>,
): Promise<PublicLinkAccessDecision<Op>> => {
  const supabase = input.supabase ?? createSupabaseServiceClient();
  const req = input.request;
  // Each branch returns the decision of its own operation; the cast only
  // joins them under the caller's `Op`.
  const decide = async (): Promise<unknown> => {
    const op = input.operation as PublicLinkOperation;
    const anyInput = input as unknown as Record<string, unknown>;
    const linkId = anyInput.linkId as string;
    const documentId = anyInput.documentId as string | undefined;
    const dataRoomId = anyInput.dataRoomId as string | undefined;
    switch (op) {
      case "resolve":
        return decideResolve({
          req,
          supabase,
          linkId,
          documentId,
          dataRoomId,
          password: anyInput.password as string | undefined,
        });
      case "file":
      case "signed-url":
      case "download":
        return decideDocumentContent(op, {
          req,
          supabase,
          linkId,
          documentId: documentId as string,
          dataRoomId,
          requestId: anyInput.requestId as string | undefined,
        });
      case "watermark":
        return decideWatermark({
          req,
          supabase,
          linkId,
          documentId: documentId as string,
          dataRoomId,
        });
      case "download-merged":
        return decideMergedDownload({
          req,
          supabase,
          linkId,
          dataRoomId: dataRoomId as string,
        });
      case "download-zip":
        return decideZipDownload({
          req,
          supabase,
          linkId,
          dataRoomId: dataRoomId as string,
        });
      case "room-zip.request":
      case "room-zip.status":
      case "room-zip.file":
        return decideRoomZip(op, {
          req,
          supabase,
          linkId,
          dataRoomId: dataRoomId as string,
        });
      case "otp":
        return decideOtp({
          req,
          supabase,
          linkId,
          documentId,
          dataRoomId,
          email: anyInput.email as string,
        });
      case "nda.status":
        return decideNdaStatus({
          req,
          supabase,
          linkId,
          documentId,
          dataRoomId,
        });
      case "nda.sign":
        return decideNdaSign({
          req,
          supabase,
          linkId,
          documentId,
          dataRoomId,
          password: anyInput.password as string | undefined,
        });
      case "events":
        return decideEvents({
          req,
          supabase,
          linkId,
          resourceId: anyInput.resourceId as string,
          resourceType: anyInput.resourceType as string,
        });
      case "comments.list":
      case "comments.read":
      case "comments.create":
      case "comments.reply":
      case "comments.resolve":
      case "comments.delete":
        return decideComments(op, {
          req,
          supabase,
          linkId,
          documentId: documentId as string,
        });
    }
  };
  return (await decide()) as PublicLinkAccessDecision<Op>;
};
