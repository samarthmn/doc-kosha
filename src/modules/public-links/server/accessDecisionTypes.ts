import type { NextRequest } from "next/server";
import type { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import type { Tables } from "@/types/generated/supabase";
import type { PublicResourceType } from "@/server/cookieConstants";
import type { PublicLanguage } from "@/modules/public-links/types";
import type { RoomLinkPermissions } from "./roomLinkDocuments";

export type ServiceClient = ReturnType<typeof createSupabaseServiceClient>;

/**
 * Every public-link operation the shared decision answers. The comment and
 * room-ZIP operations are listed here so their routes (tasks 14 and 16) can
 * call the same decision.
 */
export const PUBLIC_LINK_OPERATIONS = [
  "resolve",
  "file",
  "signed-url",
  "download",
  "download-merged",
  "download-zip",
  "watermark",
  "otp",
  "nda.status",
  "nda.sign",
  "events",
  "comments.list",
  "comments.read",
  "comments.create",
  "comments.reply",
  "comments.resolve",
  "comments.delete",
  "room-zip.request",
  "room-zip.status",
  "room-zip.file",
] as const;

export type PublicLinkOperation = (typeof PUBLIC_LINK_OPERATIONS)[number];

export type DocumentContentOperation = "file" | "signed-url" | "download";
export type CommentOperation = Extract<
  PublicLinkOperation,
  `comments.${string}`
>;
export type RoomZipOperation = Extract<
  PublicLinkOperation,
  `room-zip.${string}`
>;

/** The names used in the gate list of each operation and in the gate table. */
export type PublicLinkGateName =
  | "link"
  | "language"
  | "availability"
  | "entitlement"
  | "host"
  | "comments_option"
  | "can_download"
  | "access_cookie"
  | "password"
  | "password_before_nda"
  | "email_verification"
  | "allow_list"
  | "permissions"
  | "nda"
  | "bandwidth"
  | "room_status"
  | "resource"
  | "document_in_room"
  | "watermark_requirement"
  | "nda_template";

export type PublicLinkRow = Tables<"links">;

/** The document columns the content operations read. */
export type PublicLinkDocumentRow = Pick<
  Tables<"documents">,
  | "id"
  | "title"
  | "file_type"
  | "storage_path"
  | "converted_storage_path"
  | "conversion_status"
  | "workspace_id"
  | "data_room_id"
  | "folder_id"
  | "size_bytes"
>;

/** The room as the room-status gate loads it. */
export type PublicLinkRoomRow = Pick<
  Tables<"data_rooms">,
  "id" | "name" | "workspace_id" | "is_disabled"
>;

export type RoomListFolder = {
  id: string;
  name: string | null;
  parent_folder_id: string | null;
};

export type RoomListDocument = {
  id: string;
  title: string | null;
  file_type: string | null;
  storage_path: string | null;
  converted_storage_path: string | null;
  conversion_status: string | null;
  workspace_id: string | null;
  data_room_id: string | null;
  folder_id: string | null;
};

/** Who is asking, as the access cookies scope them. */
export type PublicLinkViewer = {
  resourceType: PublicResourceType;
  resourceId: string;
  accessCookieName: string;
  emailCookieName: string;
  /**
   * The verified email the operation works with: normalised through the
   * link's allow list where the route did so, otherwise as the cookie holds it.
   */
  verifiedEmail: string | null;
};

/**
 * What the NDA step reported when it answered `resolve` (task 18 reads it).
 * `otherChecksPass` is true only when every other check this link requires
 * passes for this request: it is never true while a password step is still
 * ahead, on a revoked or expired link, or in a disabled room.
 */
export type NdaGateReport = {
  code: "NDA_SIGN_REQUIRED" | "NDA_PDF_PENDING";
  emailVerified: boolean;
  otherChecksPass: boolean;
  /** True when both hold: the gate may name the covered document or room. */
  coveredNameAllowed: boolean;
};

export type PublicLinkAccessDenied = {
  allowed: false;
  /** The route's answer, ready to return. */
  response: Response;
  status: number;
  /** The body's `code`, if it has one. */
  code: string | null;
  /** The body's `error`, if it has one. */
  error: string | null;
  /** Set on `resolve` when the NDA step answered. */
  nda?: NdaGateReport;
};

export type HostContext = {
  domainVerified: boolean;
  verifiedDomainHost: string | null;
};

export type DocumentContentAccess = {
  link: PublicLinkRow;
  viewer: PublicLinkViewer;
  document: PublicLinkDocumentRow;
  /** The link's room, when the link is a room link. */
  room: PublicLinkRoomRow | null;
};

export type WatermarkAccess = {
  link: PublicLinkRow;
  viewer: PublicLinkViewer;
  /** Loaded only for a room link (the document-in-room check). */
  document: Pick<
    PublicLinkDocumentRow,
    "id" | "data_room_id" | "folder_id"
  > | null;
  room: PublicLinkRoomRow | null;
};

export type MergedDownloadAccess = {
  link: PublicLinkRow;
  viewer: PublicLinkViewer;
  room: PublicLinkRoomRow;
  /** The room's files the viewer may take, sorted by title. */
  documents: RoomListDocument[];
};

export type ZipDownloadAccess = {
  link: PublicLinkRow;
  viewer: PublicLinkViewer;
  room: PublicLinkRoomRow;
  /** The room's folders and files the viewer may take. */
  folders: RoomListFolder[];
  documents: RoomListDocument[];
};

export type RoomZipAccess = {
  link: PublicLinkRow;
  viewer: PublicLinkViewer;
  room: PublicLinkRoomRow;
  /**
   * The per-viewer room rules. Apply them to every file with
   * `filterRoomLinkContent` or `isDocumentAllowedForRoomLink`.
   */
  permissions: RoomLinkPermissions;
};

type ResolveCommon = {
  link: PublicLinkRow;
  publicLanguage: PublicLanguage;
  host: HostContext;
  verifiedEmail: string | null;
};

export type ResolveDocumentAccess = ResolveCommon & {
  kind: "document";
  documentId: string;
  /** True when the access cookie or the given password proved the password. */
  passwordMatches: boolean;
};

export type ResolveRoomAccess = ResolveCommon & {
  kind: "data_room";
  dataRoomId: string;
  room: Pick<
    Tables<"data_rooms">,
    | "id"
    | "name"
    | "description"
    | "workspace_id"
    | "created_at"
    | "is_disabled"
  >;
  permissions: RoomLinkPermissions;
};

export type ResolveRoomDocument = Pick<
  Tables<"documents">,
  | "id"
  | "title"
  | "file_type"
  | "num_pages"
  | "storage_path"
  | "converted_storage_path"
  | "conversion_status"
  | "workspace_id"
  | "data_room_id"
  | "folder_id"
>;

export type ResolveRoomDocumentAccess = ResolveCommon & {
  kind: "data_room_document";
  documentId: string;
  dataRoomId: string;
  document: ResolveRoomDocument;
  /** An open-once link already spent by this viewer's room session. */
  hasConsumedOpenOnceAccess: boolean;
};

export type ResolveAccess =
  ResolveDocumentAccess | ResolveRoomAccess | ResolveRoomDocumentAccess;

export type OtpAccess = {
  link: Pick<
    PublicLinkRow,
    | "id"
    | "document_id"
    | "data_room_id"
    | "workspace_id"
    | "public_language_override"
  >;
  publicLanguage: PublicLanguage;
  /** The address the code is stored and sent for. */
  emailForOtp: string;
};

export type NdaStatusAccess = {
  link: Pick<PublicLinkRow, "id" | "workspace_id" | "public_language_override">;
  publicLanguage: PublicLanguage;
  /** The email the verified-email cookie holds. */
  email: string;
};

export type NdaSignAccess = {
  link: Pick<
    PublicLinkRow,
    "workspace_id" | "nda_template_snapshot_html" | "public_language_override"
  >;
  publicLanguage: PublicLanguage;
  email: string;
  ndaTemplateSnapshotHtml: string;
  /** The document's title or the room's name, and its workspace. */
  resource: { title: string | null; workspaceId: string };
};

/** What the events and feedback handlers receive about the viewer. */
export type PublicEventsAccessContext = {
  workspaceId: string;
  verifiedEmail: string | null;
  collectEmailForAnalytics: boolean;
  /** The link's "Allow feedback" switch. */
  showFeedback: boolean;
  /** What the link shares: one file, or a data room. */
  linkResourceType: "document" | "data_room";
  documentFileType?: string | null;
  documentStoragePath?: string | null;
};

export type EventsAccess = {
  context: PublicEventsAccessContext;
  /** Kept beside the context: the context is spread into the handlers. */
  linkPasswordHash: string | null;
};

export type CommentsAccess = {
  link: PublicLinkRow;
  documentId: string;
  /** Normalised through the allow list; null when the viewer is unverified. */
  verifiedEmail: string | null;
};

export type AccessByOperation = {
  resolve: ResolveAccess;
  file: DocumentContentAccess;
  "signed-url": DocumentContentAccess;
  download: DocumentContentAccess;
  "download-merged": MergedDownloadAccess;
  "download-zip": ZipDownloadAccess;
  watermark: WatermarkAccess;
  otp: OtpAccess;
  "nda.status": NdaStatusAccess;
  "nda.sign": NdaSignAccess;
  events: EventsAccess;
} & Record<CommentOperation, CommentsAccess> &
  Record<RoomZipOperation, RoomZipAccess>;

export type PublicLinkAccessAllowed<Op extends PublicLinkOperation> = {
  allowed: true;
  operation: Op;
} & AccessByOperation[Op];

export type PublicLinkAccessDecision<Op extends PublicLinkOperation> =
  PublicLinkAccessAllowed<Op> | PublicLinkAccessDenied;

type InputBase = {
  request: NextRequest;
  /** Reuse the route's client; a new service client otherwise. */
  supabase?: ServiceClient;
};

export type PublicLinkAccessInput =
  | (InputBase & {
      operation: "resolve";
      linkId: string;
      documentId?: string;
      dataRoomId?: string;
      password?: string;
    })
  | (InputBase & {
      operation: DocumentContentOperation | "watermark";
      linkId: string;
      documentId: string;
      dataRoomId?: string;
      /** `file` only: answers the file route's infrastructure failures. */
      requestId?: string;
    })
  | (InputBase & {
      operation: "download-merged" | "download-zip" | RoomZipOperation;
      linkId: string;
      dataRoomId: string;
    })
  | (InputBase & {
      operation: "otp";
      linkId: string;
      documentId?: string;
      dataRoomId?: string;
      /** The normalised address the viewer asked a code for. */
      email: string;
    })
  | (InputBase & {
      operation: "nda.status";
      linkId: string;
      documentId?: string;
      dataRoomId?: string;
    })
  | (InputBase & {
      operation: "nda.sign";
      linkId: string;
      documentId?: string;
      dataRoomId?: string;
      /** A room link's password, when no access cookie proves it. */
      password?: string;
    })
  | (InputBase & {
      operation: "events";
      linkId: string;
      resourceId: string;
      resourceType: string;
    })
  | (InputBase & {
      operation: CommentOperation;
      linkId: string;
      documentId: string;
    });

/** The input of one operation. */
export type InputFor<Op extends PublicLinkOperation> =
  PublicLinkAccessInput extends infer I
    ? I extends { operation: infer O }
      ? Op extends O
        ? Omit<I, "operation"> & { operation: Op }
        : never
      : never
    : never;
