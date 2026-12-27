import "server-only";

import { createHash, randomUUID } from "node:crypto";
import type {
  ExtensionRedactionSuggestion,
  ExtensionRedactionSuggestionInput,
  ExtensionRedactionSuggestionSource,
} from "@dockosha/extension-api";
import type { DocumentProcessingProvider } from "@dockosha/provider-interface";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import {
  DATA_ROOM_STORAGE_BUCKET_NAME,
  REDACTION_OPERATION_TIMEOUT_MS,
  STORAGE_BUCKET_NAME,
} from "@/lib/constants";
import { describeRedactionWarnings } from "@/lib/redactionWarnings";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { replaceWithVersioning } from "@/modules/document-versioning";
import {
  isDocumentVersioningError,
  VersioningPreMutationConflictError,
} from "@/modules/document-versioning/server/errors";
import { documentProcessingProvider } from "@/server/documentProcessing/provider";
import {
  engineFailureSchema,
  toPublicEngineErrorResponse,
} from "@/server/engineErrors";
import { formatPageList } from "@/modules/documents/pageList";
import {
  createOperationDeadline,
  remainingOperationTimeMs,
} from "@/server/operationDeadline";
import type { RedactionWarningCode } from "@/server/redactionService";
import {
  callerAuditActor,
  callerAuditActorDisplay,
  callerAuditActorJson,
  readCallerPermission,
  type CallerPermissionReader,
  parseServiceCaller,
  serviceConflict,
  serviceFailure,
  serviceForbidden,
  serviceInvalidInput,
  serviceNotFound,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceFailure,
  type ServiceResult,
  type ServiceSuccess,
} from "@/server/serviceCaller";
import { deleteMany, putBuffer } from "@/server/storage";
import {
  buildStoragePath,
  buildUniqueUploadFilename,
} from "@/server/storage/storagePaths";
import type { Json } from "@/types/generated/supabase";
import { ensurePdfFileName } from "@/modules/documents/redactionNaming";
import {
  recordDocumentFileChange,
  type RunAfterResponse,
} from "@/modules/documents/server/documentLifecycle";
import {
  classifyPageEngineFailure,
  downloadPermittedRendition,
  resolvePermittedRendition,
  type PermittedRenditionDeps,
  type RenditionUnavailableStatus,
} from "@/modules/documents/server/permittedRendition";
import {
  redactionAreasSchema,
  refused,
  runDocumentRedaction,
  type DocumentRedactionDeps,
  type DocumentRedactionRefusal,
  type RedactionArea,
} from "@/modules/documents/server/redaction";
import {
  findPicturePages,
  type PageImagesProvider,
} from "@/modules/documents/server/redactionPictures";
import { isStoragePathReferenced } from "@/modules/documents/server/uploadCompletions";
import {
  computeVersionRef,
  isVersionRef,
  VERSION_REF_PATTERN,
  type VersionRef,
} from "@/modules/documents/server/versionRef";

// Redaction suggestions (Pre-AI item 21).
//
// A suggestion set names regions to remove from one version of a document,
// and the pages nothing was looked for on. Its page numbers are checked
// against the real page count of that version when it arrives.
// Nothing is removed until a person approves suggestions, one by one or all of
// one kind, in the redaction studio or the review dialog of the document's
// page, and applies them. Applying:
//
// 1. claims the set (one apply at a time) after checking, in the database,
//    the caller's edit right, that the set, the version the person saw and
//    the document's current version all agree, and that at least one
//    suggestion is approved;
// 2. sends only the approved regions through the same server logic as
//    `/api/documents/redaction` (`runDocumentRedaction`). A region that
//    touches a picture removes all of it, so that needs the person's
//    confirmation first (PICTURE_WILL_BE_REMOVED);
// 3. reads the engine output's text inside every approved region (item 16's
//    `pageText` with regions). If any glyph, visible or hidden, remains in a
//    region, if the engine failed, or if the installed engine cannot read
//    page text, nothing is saved and the caller gets an error. A visually
//    covered but readable result is never kept;
// 4. stores the output as a new file and replaces the document's current
//    file through the versioning service (the previous file stays in version
//    history as for any redaction-replace). One transaction saves it, only
//    while the checked version is still current (else VERSION_CHANGED) and
//    the caller may still edit the document (else FORBIDDEN). A refused save
//    also deletes the new file;
// 5. marks the set applied, invalidates the document's derived content and
//    fires `document.redacted` (item 18).
//
// Rejecting every suggestion leaves the file untouched: nothing reaches the
// engine. A set made for an earlier version is out of date and is refused
// for review and apply.

const REDACTION_SUGGESTION_SOURCES = [
  "ai",
  "synthetic",
] as const satisfies readonly ExtensionRedactionSuggestionSource[];

export const REDACTION_SUGGESTIONS_MAX_PER_SET = 800;
export const REDACTION_SUGGESTION_LABEL_MAX = 120;

export type RedactionSuggestionState = "pending" | "approved" | "rejected";

export type RedactionSuggestionView = ExtensionRedactionSuggestion & {
  reviewedAt: string | null;
};

export type RedactionSuggestionSetView = {
  id: string;
  documentId: string;
  versionRef: VersionRef;
  source: ExtensionRedactionSuggestionSource;
  /** The key the set was submitted with. */
  requestKey: string | null;
  /** Pages of that version; null for a set stored before it was kept. */
  pageCount: number | null;
  /** Zero-based pages nothing was looked for on. */
  uncheckedPages: number[];
  createdAt: string;
  appliedAt: string | null;
  appliedVersionRef: VersionRef | null;
  /** Another apply of this set is in progress. */
  applying: boolean;
  /** Made for a version that is no longer the document's current one. */
  outOfDate: boolean;
  suggestions: RedactionSuggestionView[];
};

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidSchema = z.string().regex(UUID_PATTERN);
const versionRefSchema = z.string().regex(VERSION_REF_PATTERN);

/** Control characters become spaces (labels and file names are one line). */
const withoutControlCharacters = (value: string): string =>
  Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? " " : character;
  }).join("");

const percent = z.number().finite().min(0).max(100);

const regionSchema = z
  .object({
    left: percent,
    top: percent,
    width: z.number().finite().gt(0).max(100),
    height: z.number().finite().gt(0).max(100),
  })
  .strict()
  .refine(
    (region) =>
      region.left + region.width <= 100 && region.top + region.height <= 100,
    "The region must stay inside the page (0 to 100 percent).",
  );

const MAX_PAGES = 100_000;
const pageIndexSchema = z
  .number()
  .int()
  .min(0)
  .max(MAX_PAGES - 1);

const suggestionInputSchema = z
  .object({
    pageIndex: pageIndexSchema,
    region: regionSchema,
    label: z
      .string()
      .transform((value) => withoutControlCharacters(value).trim())
      .pipe(z.string().min(1).max(REDACTION_SUGGESTION_LABEL_MAX)),
  })
  .strict();

const submitInputSchema = z
  .object({
    documentId: uuidSchema,
    versionRef: versionRefSchema,
    suggestions: z
      .array(suggestionInputSchema)
      .max(REDACTION_SUGGESTIONS_MAX_PER_SET),
    uncheckedPages: z.array(pageIndexSchema).max(MAX_PAGES).optional(),
    requestKey: z.string().trim().min(1).max(200).optional(),
    source: z.enum(REDACTION_SUGGESTION_SOURCES),
  })
  .strict()
  .refine(
    (input) =>
      input.suggestions.length > 0 || (input.uncheckedPages ?? []).length > 0,
    "Name at least one suggestion or one page that was not checked.",
  );

const stateSchema = z.enum(["pending", "approved", "rejected"]);

const storedSuggestionSchema = z.object({
  id: z.string().uuid(),
  pageIndex: z.number().int().nonnegative(),
  region: z.object({
    left: z.number(),
    top: z.number(),
    width: z.number(),
    height: z.number(),
  }),
  label: z.string(),
  state: stateSchema,
  reviewedAt: z.string().nullable(),
});

const storedSetSchema = z.object({
  id: z.string().uuid(),
  documentId: z.string().uuid(),
  versionRef: z.string().refine(isVersionRef),
  source: z.enum(REDACTION_SUGGESTION_SOURCES),
  // Missing until the database has 20261228100000_review_redaction_kind.sql.
  requestKey: z.string().nullable().default(null),
  pageCount: z.number().int().positive().nullable(),
  uncheckedPages: z.array(z.number().int().nonnegative()),
  createdAt: z.string(),
  appliedAt: z.string().nullable(),
  appliedVersionRef: z.string().refine(isVersionRef).nullable(),
  applying: z.boolean(),
  suggestions: z.array(storedSuggestionSchema),
});

type StoredSet = z.infer<typeof storedSetSchema>;

const failureCodeSchema = z.enum([
  "NOT_FOUND",
  "FORBIDDEN",
  "VERSION_CHANGED",
  "DOCUMENT_DELETING",
  "REQUEST_KEY_REUSED",
  "INVALID_INPUT",
  "PAGE_COUNT_UNKNOWN",
  "PAGE_OUT_OF_RANGE",
  "SET_APPLIED",
  "SET_BUSY",
  "NOTHING_APPROVED",
]);

type SuggestionFailureCode = z.infer<typeof failureCodeSchema>;

const refusalSchema = z.object({
  ok: z.literal(false),
  code: failureCodeSchema,
});

const submitAnswerSchema = z.union([
  z.object({
    ok: z.literal(true),
    replayed: z.boolean(),
    set: storedSetSchema,
  }),
  refusalSchema,
]);

const listAnswerSchema = z
  .object({
    currentVersionRef: z.string().refine(isVersionRef),
    sets: z.array(storedSetSchema),
  })
  .nullable();

const reviewAnswerSchema = z.union([
  z.object({ ok: z.literal(true), set: storedSetSchema }),
  refusalSchema,
]);

const claimAnswerSchema = z.union([
  z.object({
    ok: z.literal(true),
    applyToken: z.string().uuid(),
    documentId: z.string().uuid(),
    dataRoomId: z.string().uuid().nullable(),
    folderId: z.string().uuid().nullable(),
    storagePath: z.string().min(1),
    regions: z.array(
      z.object({
        suggestionId: z.string().uuid(),
        pageIndex: z.number().int().nonnegative(),
        left: z.number(),
        top: z.number(),
        width: z.number(),
        height: z.number(),
      }),
    ),
  }),
  refusalSchema,
]);

// ---------------------------------------------------------------------------
// Database (narrow local schema: the generated types are regenerated once at
// integration)
// ---------------------------------------------------------------------------

type SuggestionsDatabase = {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: {
      store_redaction_suggestions: {
        Args: {
          p_user_id: string;
          p_actor: Json;
          p_actor_key: string;
          p_workspace_id: string;
          p_document_id: string;
          p_version_ref: string;
          p_source: string;
          p_request_key: string | null;
          p_suggestions: Json;
          p_unchecked_pages: number[];
          p_page_count: number | null;
        };
        Returns: Json;
      };
      list_redaction_suggestion_sets: {
        Args: {
          p_workspace_id: string;
          p_document_id: string;
          p_limit: number;
        };
        Returns: Json;
      };
      review_redaction_suggestion: {
        Args: {
          p_user_id: string;
          p_workspace_id: string;
          p_suggestion_id: string;
          p_state: string;
        };
        Returns: Json;
      };
      review_redaction_suggestion_kind: {
        Args: {
          p_user_id: string;
          p_workspace_id: string;
          p_set_id: string;
          p_label: string;
          p_state: string;
        };
        Returns: Json;
      };
      claim_redaction_suggestion_apply: {
        Args: {
          p_user_id: string;
          p_workspace_id: string;
          p_set_id: string;
          p_version_ref: string;
        };
        Returns: Json;
      };
      finish_redaction_suggestion_apply: {
        Args: {
          p_workspace_id: string;
          p_set_id: string;
          p_apply_token: string;
          p_applied: boolean;
          p_user_id: string;
          p_result_version_ref: string | null;
        };
        Returns: boolean;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

type SuggestionsClient = SupabaseClient<SuggestionsDatabase>;
type ServiceClient = ReturnType<typeof createSupabaseServiceClient>;

type TextCheckProvider = Pick<DocumentProcessingProvider, "capabilities"> & {
  pageText?: DocumentProcessingProvider["pageText"];
};

type SuggestionsProvider = TextCheckProvider &
  PageImagesProvider &
  Pick<DocumentProcessingProvider, "pageCount">;

export type RedactionSuggestionsDeps = DocumentRedactionDeps & {
  createServiceClient?: () => ServiceClient;
  hasPermission?: CallerPermissionReader;
  provider?: SuggestionsProvider;
  put?: typeof putBuffer;
  remove?: typeof deleteMany;
  isReferenced?: typeof isStoragePathReferenced;
  replace?: typeof replaceWithVersioning;
  /** Runs hooks and cleanup after the response (Next's `after`). */
  runAfterResponse?: RunAfterResponse;
};

const serviceClientOf = (deps: RedactionSuggestionsDeps): ServiceClient =>
  (deps.createServiceClient ?? createSupabaseServiceClient)();

const suggestionsClientOf = (deps: RedactionSuggestionsDeps) =>
  serviceClientOf(deps) as unknown as SuggestionsClient;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const REFUSALS: Record<SuggestionFailureCode, () => ServiceFailure> = {
  NOT_FOUND: () => serviceNotFound(),
  FORBIDDEN: () =>
    serviceForbidden("You need edit access to this document to do this."),
  VERSION_CHANGED: () =>
    serviceConflict(
      "The document changed after these suggestions were made. They are out of date and cannot be used.",
      "VERSION_CHANGED",
    ),
  DOCUMENT_DELETING: () =>
    serviceConflict(
      "This document is being deleted.",
      "DOCUMENT_DELETION_IN_PROGRESS",
    ),
  REQUEST_KEY_REUSED: () =>
    serviceConflict(
      "This request key was already used for different suggestions.",
      "REQUEST_KEY_REUSED",
    ),
  INVALID_INPUT: () => serviceInvalidInput("The suggestions are not valid."),
  PAGE_COUNT_UNKNOWN: () =>
    serviceFailure(
      503,
      "PAGE_COUNT_UNKNOWN",
      "The document's pages could not be counted, so nothing was stored. Try again shortly.",
    ),
  PAGE_OUT_OF_RANGE: () =>
    serviceFailure(
      400,
      "PAGE_OUT_OF_RANGE",
      "A suggestion or an unchecked page is past the end of the document.",
    ),
  SET_APPLIED: () =>
    serviceConflict(
      "These suggestions were already applied.",
      "SUGGESTIONS_APPLIED",
    ),
  SET_BUSY: () =>
    serviceConflict(
      "These suggestions are being applied right now. Try again shortly.",
      "SUGGESTIONS_BUSY",
    ),
  NOTHING_APPROVED: () =>
    serviceFailure(
      400,
      "NOTHING_APPROVED",
      "Approve at least one suggestion before applying.",
    ),
};

const actorKeyOf = (caller: ServiceCaller): string => {
  const actor = caller.actor;
  return actor.type === "member"
    ? `member:${actor.userId.toLowerCase()}`
    : actor.ref;
};

const toExtensionSuggestion = (
  suggestion: StoredSet["suggestions"][number],
): RedactionSuggestionView => ({
  id: suggestion.id,
  pageIndex: suggestion.pageIndex,
  region: { ...suggestion.region },
  label: suggestion.label,
  state: suggestion.state,
  reviewedAt: suggestion.reviewedAt,
});

const toSetView = (
  set: StoredSet,
  currentVersionRef: VersionRef | null,
): RedactionSuggestionSetView => ({
  id: set.id,
  documentId: set.documentId,
  versionRef: set.versionRef,
  source: set.source,
  requestKey: set.requestKey,
  pageCount: set.pageCount,
  uncheckedPages: [...set.uncheckedPages],
  createdAt: set.createdAt,
  appliedAt: set.appliedAt,
  appliedVersionRef: set.appliedVersionRef,
  applying: set.applying,
  outOfDate: currentVersionRef !== null && set.versionRef !== currentVersionRef,
  suggestions: set.suggestions.map(toExtensionSuggestion),
});

type DocumentScopeRow = {
  id: string;
  workspace_id: string;
  data_room_id: string | null;
  storage_path: string;
};

const loadDocumentScope = async (
  supabase: ServiceClient,
  workspaceId: string,
  documentId: string,
): Promise<{ ok: true; row: DocumentScopeRow | null } | { ok: false }> => {
  const { data, error } = await supabase
    .from("documents")
    .select("id,workspace_id,data_room_id,storage_path")
    .eq("id", documentId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) {
    console.error("[redaction.suggestions] document lookup failed", {
      error,
    });
    return { ok: false };
  }
  return { ok: true, row: (data as DocumentScopeRow | null) ?? null };
};

const canOnScope = (
  caller: ServiceCaller,
  dataRoomId: string | null,
  right: "read" | "edit",
  hasPermission: CallerPermissionReader,
): Promise<boolean | null> =>
  dataRoomId
    ? hasPermission(caller, {
        kind: right === "read" ? "data_room.read" : "data_room.edit",
        roomId: dataRoomId,
      })
    : hasPermission(caller, {
        kind:
          right === "read"
            ? "workspace_documents.read"
            : "workspace_documents.edit",
      });

// ---------------------------------------------------------------------------
// Submit (also `services.redaction.submitSuggestions` for the add-on)
// ---------------------------------------------------------------------------

export type SubmitRedactionSuggestionsInput = {
  documentId: string;
  versionRef: string;
  /** May be empty only with `uncheckedPages`. */
  suggestions: readonly ExtensionRedactionSuggestionInput[];
  /** Zero-based pages nothing was looked for on. */
  uncheckedPages?: readonly number[];
  requestKey?: string;
  source: ExtensionRedactionSuggestionSource;
};

const RENDITION_REFUSALS: Record<
  RenditionUnavailableStatus,
  () => ServiceFailure
> = {
  not_accessible: () => serviceNotFound(),
  not_converted: () =>
    serviceConflict(
      "This file has no finished PDF version yet, so it can't be redacted.",
      "NOT_CONVERTED",
    ),
  unsupported_format: () =>
    serviceFailure(
      422,
      "UNSUPPORTED_FORMAT",
      "This file can't be read as a PDF, so it can't be redacted.",
    ),
};

/**
 * The page count of the version's PDF, counted by the engine. The stored
 * count is not used: it can be missing or come from a browser. Reads the file
 * only for a caller who may edit the document.
 */
const countVersionPages = async (
  who: ServiceCaller,
  documentId: string,
  versionRef: VersionRef,
  deps: RedactionSuggestionsDeps,
): Promise<ServiceResult<{ pageCount: number }>> => {
  const renditionDeps: PermittedRenditionDeps = {
    createServiceClient: deps.createServiceClient,
    hasPermission: deps.hasPermission,
    downloadBounded: deps.download,
  };
  const deadline = createOperationDeadline(REDACTION_OPERATION_TIMEOUT_MS);
  const resolved = await resolvePermittedRendition(
    who,
    documentId,
    renditionDeps,
  );
  if (!resolved.ok) return resolved;
  if (resolved.lookup.kind === "unavailable") {
    return RENDITION_REFUSALS[resolved.lookup.status]();
  }
  const rendition = resolved.lookup.rendition;
  if (rendition.versionRef !== versionRef) return REFUSALS.VERSION_CHANGED();
  const mayEdit = await canOnScope(
    who,
    rendition.dataRoomId,
    "edit",
    deps.hasPermission ?? readCallerPermission,
  );
  if (mayEdit === null) {
    return serviceServerError("Failed to load the document.");
  }
  if (!mayEdit) return REFUSALS.FORBIDDEN();

  const downloaded = await downloadPermittedRendition(
    rendition,
    { deadline, operation: "page_count" },
    renditionDeps,
  );
  if (!downloaded.ok) return downloaded;
  const timeoutMs = remainingOperationTimeMs(deadline);
  if (timeoutMs <= 0) return REFUSALS.PAGE_COUNT_UNKNOWN();
  const counted = await (deps.provider ?? documentProcessingProvider).pageCount(
    downloaded.bytes,
    timeoutMs,
  );
  if (!counted.ok) {
    const outcome = classifyPageEngineFailure(counted, "page_text");
    if (outcome.kind === "failure") return outcome.failure;
    return outcome.status === "unsupported_format"
      ? RENDITION_REFUSALS.unsupported_format()
      : REFUSALS.PAGE_COUNT_UNKNOWN();
  }
  return serviceOk({ pageCount: counted.pageCount });
};

/**
 * Stores a set of suggestions for the document's current version, for a
 * person to review. The caller's user needs edit rights on the document;
 * `versionRef` must be the current one (409 VERSION_CHANGED), and every page
 * must exist in it (400 PAGE_OUT_OF_RANGE). The same `requestKey` from the
 * same actor returns the first set.
 */
export const submitRedactionSuggestions = async (
  caller: ServiceCaller,
  input: SubmitRedactionSuggestionsInput,
  deps: RedactionSuggestionsDeps = {},
): Promise<
  ServiceResult<{
    setId: string;
    versionRef: VersionRef;
    suggestions: ExtensionRedactionSuggestion[];
    replayed: boolean;
  }>
> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;
  const parsed = submitInputSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return serviceInvalidInput(
      issue?.message &&
        (issue.path.includes("region") || issue.path.length === 0)
        ? issue.message
        : "The suggestions are not valid. Each needs a page, a region inside the page (0 to 100 percent) and a label.",
    );
  }
  const documentId = parsed.data.documentId.toLowerCase();

  try {
    // Without a count the database still answers first whether the caller may
    // submit, whether the key was used and whether the version is current.
    const counted = await countVersionPages(
      who,
      documentId,
      parsed.data.versionRef,
      deps,
    );
    const { data, error } = await suggestionsClientOf(deps).rpc(
      "store_redaction_suggestions",
      {
        p_user_id: who.userId.toLowerCase(),
        p_actor: callerAuditActorJson(who),
        p_actor_key: actorKeyOf(who),
        p_workspace_id: who.workspaceId.toLowerCase(),
        p_document_id: documentId,
        p_version_ref: parsed.data.versionRef,
        p_source: parsed.data.source,
        p_request_key: parsed.data.requestKey ?? null,
        p_suggestions: parsed.data.suggestions as unknown as Json,
        p_unchecked_pages: parsed.data.uncheckedPages ?? [],
        p_page_count: counted.ok ? counted.pageCount : null,
      },
    );
    if (error) {
      console.error("[redaction.suggestions] submit failed", { error });
      return serviceServerError("Failed to store the suggestions.");
    }
    const answer = submitAnswerSchema.safeParse(data);
    if (!answer.success) {
      console.error("[redaction.suggestions] unexpected submit answer");
      return serviceServerError("Failed to store the suggestions.");
    }
    if (!answer.data.ok) {
      // Only the count was missing: say why.
      return answer.data.code === "PAGE_COUNT_UNKNOWN" && !counted.ok
        ? counted
        : REFUSALS[answer.data.code]();
    }
    const set = answer.data.set;
    return serviceOk({
      setId: set.id,
      versionRef: set.versionRef,
      suggestions: set.suggestions.map((suggestion) => ({
        id: suggestion.id,
        pageIndex: suggestion.pageIndex,
        region: { ...suggestion.region },
        label: suggestion.label,
        state: suggestion.state,
      })),
      replayed: answer.data.replayed,
    });
  } catch (error) {
    console.error("[redaction.suggestions] submit failed", { error });
    return serviceServerError("Failed to store the suggestions.");
  }
};

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

/**
 * The document's newest suggestion sets (at most 10) with the current
 * version reference and its file; each set says whether it is out of date.
 * Needs read rights on the document.
 */
export const listRedactionSuggestions = async (
  caller: ServiceCaller,
  input: { documentId: string },
  deps: RedactionSuggestionsDeps = {},
): Promise<
  ServiceResult<{
    versionRef: VersionRef;
    /**
     * The file `versionRef` stands for, so that a page can tell whether it
     * shows that file. Null when it was replaced during this call.
     */
    storagePath: string | null;
    sets: RedactionSuggestionSetView[];
  }>
> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;
  const documentId = uuidSchema.safeParse(input.documentId);
  if (!documentId.success) return serviceNotFound();

  try {
    const supabase = serviceClientOf(deps);
    const scope = await loadDocumentScope(
      supabase,
      who.workspaceId.toLowerCase(),
      documentId.data.toLowerCase(),
    );
    if (!scope.ok) return serviceServerError("Failed to load the document.");
    if (!scope.row) return serviceNotFound();
    const allowed = await canOnScope(
      who,
      scope.row.data_room_id,
      "read",
      deps.hasPermission ?? readCallerPermission,
    );
    if (allowed === null) {
      return serviceServerError("Failed to load the document.");
    }
    if (!allowed) return serviceNotFound();

    const { data, error } = await (
      supabase as unknown as SuggestionsClient
    ).rpc("list_redaction_suggestion_sets", {
      p_workspace_id: scope.row.workspace_id,
      p_document_id: scope.row.id,
      p_limit: 10,
    });
    if (error) {
      console.error("[redaction.suggestions] list failed", { error });
      return serviceServerError("Failed to load the suggestions.");
    }
    const answer = listAnswerSchema.safeParse(data);
    if (!answer.success) {
      console.error("[redaction.suggestions] unexpected list answer");
      return serviceServerError("Failed to load the suggestions.");
    }
    if (!answer.data) return serviceNotFound();
    const current = answer.data.currentVersionRef;
    const readVersionRef = computeVersionRef({
      workspaceId: scope.row.workspace_id,
      documentId: scope.row.id,
      storagePath: scope.row.storage_path,
    });
    return serviceOk({
      versionRef: current,
      storagePath: readVersionRef === current ? scope.row.storage_path : null,
      sets: answer.data.sets.map((set) => toSetView(set, current)),
    });
  } catch (error) {
    console.error("[redaction.suggestions] list failed", { error });
    return serviceServerError("Failed to load the suggestions.");
  }
};

// ---------------------------------------------------------------------------
// Review
// ---------------------------------------------------------------------------

const labelSchema = z
  .string()
  .trim()
  .min(1)
  .max(REDACTION_SUGGESTION_LABEL_MAX);

/** One review call of the database, and its answer for the screen. */
const saveReview = async (
  call: (
    client: SuggestionsClient,
  ) => PromiseLike<{ data: unknown; error: unknown }>,
  deps: RedactionSuggestionsDeps,
): Promise<ServiceResult<{ set: RedactionSuggestionSetView }>> => {
  try {
    const { data, error } = await call(suggestionsClientOf(deps));
    if (error) {
      console.error("[redaction.suggestions] review failed", { error });
      return serviceServerError("Failed to save the review.");
    }
    const answer = reviewAnswerSchema.safeParse(data);
    if (!answer.success) {
      console.error("[redaction.suggestions] unexpected review answer");
      return serviceServerError("Failed to save the review.");
    }
    if (!answer.data.ok) return REFUSALS[answer.data.code]();
    // A set the review accepted is current: the database checked.
    return serviceOk({
      set: toSetView(answer.data.set, answer.data.set.versionRef),
    });
  } catch (error) {
    console.error("[redaction.suggestions] review failed", { error });
    return serviceServerError("Failed to save the review.");
  }
};

/**
 * Approves, rejects or resets one suggestion. Needs edit rights; refused
 * for a set that is applied, being applied or out of date.
 */
export const reviewRedactionSuggestion = async (
  caller: ServiceCaller,
  input: { suggestionId: string; state: RedactionSuggestionState },
  deps: RedactionSuggestionsDeps = {},
): Promise<ServiceResult<{ set: RedactionSuggestionSetView }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;
  const suggestionId = uuidSchema.safeParse(input.suggestionId);
  if (!suggestionId.success) return serviceNotFound();
  const state = stateSchema.safeParse(input.state);
  if (!state.success) {
    return serviceInvalidInput(
      "The state must be pending, approved or rejected.",
    );
  }

  return saveReview(
    (client) =>
      client.rpc("review_redaction_suggestion", {
        p_user_id: who.userId.toLowerCase(),
        p_workspace_id: who.workspaceId.toLowerCase(),
        p_suggestion_id: suggestionId.data.toLowerCase(),
        p_state: state.data,
      }),
    deps,
  );
};

/**
 * Approves, rejects or resets every suggestion of one kind (the same label)
 * in one set, in one step. The same checks as for one suggestion.
 */
export const reviewRedactionSuggestionKind = async (
  caller: ServiceCaller,
  input: { setId: string; label: string; state: RedactionSuggestionState },
  deps: RedactionSuggestionsDeps = {},
): Promise<ServiceResult<{ set: RedactionSuggestionSetView }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;
  const setId = uuidSchema.safeParse(input.setId);
  if (!setId.success) return serviceNotFound();
  const label = labelSchema.safeParse(input.label);
  const state = stateSchema.safeParse(input.state);
  if (!label.success || !state.success) {
    return serviceInvalidInput(
      "Name a kind of the set, and the state pending, approved or rejected.",
    );
  }

  return saveReview(
    (client) =>
      client.rpc("review_redaction_suggestion_kind", {
        p_user_id: who.userId.toLowerCase(),
        p_workspace_id: who.workspaceId.toLowerCase(),
        p_set_id: setId.data.toLowerCase(),
        p_label: label.data,
        p_state: state.data,
      }),
    deps,
  );
};

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

export type ApplyRedactionSuggestionsInput = {
  setId: string;
  /** The version the person reviewed. */
  versionRef: string;
  /**
   * The person's yes to 409 PICTURE_WILL_BE_REMOVED, with the `areas` and
   * `pages` of that answer: whole pictures go with the regions that touch them.
   *
   * A yes counts only for what the person saw: while the file and the approved
   * areas are the same, and while the question would name nothing more than the
   * yes does. Otherwise nothing is saved and the question comes again.
   */
  picturesConfirmed?: { areas: string; pages: number[] };
  /**
   * The person's yes to 409 REDACTION_WARNING, with the `areas` and `warnings`
   * of that answer: the engine removed more than the regions
   * (`over_redaction`), or text under a black area or a copy of removed content
   * may be left. It counts as above.
   */
  warningsAccepted?: { areas: string; warnings: string[] };
};

/** What a question names, for the yes to name it again. */
export type RedactionApplyFailure = ServiceFailure & {
  /** With both questions: stands for the file and its approved areas. */
  areas?: string;
  /** With PICTURE_WILL_BE_REMOVED. Zero-based. */
  pages?: readonly number[];
  /** With REDACTION_WARNING. */
  warnings?: readonly RedactionWarningCode[];
};

export type AppliedRedactionSuggestions = {
  documentId: string;
  /** The redacted file's version reference. */
  versionRef: VersionRef;
  previousVersionRef: VersionRef;
  appliedSuggestions: number;
  pageCount: number | null;
  warningCodes: RedactionWarningCode[];
};

const applyInputSchema = z
  .object({
    setId: uuidSchema,
    versionRef: versionRefSchema,
    picturesConfirmed: z
      .object({
        areas: z.string().max(64),
        pages: z.array(z.number().int().nonnegative()).max(100_000),
      })
      .optional(),
    warningsAccepted: z
      .object({
        areas: z.string().max(64),
        warnings: z.array(z.string().max(64)).max(100),
      })
      .optional(),
  })
  .strict();

/** The same for the same areas of the same file, in any order. */
const markOfAreas = (
  storagePath: string,
  areas: readonly RedactionArea[],
): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        storagePath,
        areas
          .map(({ pageIndex, left, top, width, height }) =>
            JSON.stringify([pageIndex, left, top, width, height]),
          )
          .sort(),
      ]),
    )
    .digest("hex");

/** Whether a yes that named these things covers all that is asked about now. */
const covers = <Item>(named: readonly Item[], now: readonly Item[]): boolean =>
  now.every((item) => named.includes(item));

const pictureRefusal = (pages: number[]) =>
  refused(
    409,
    `An approved region touches a picture on ${formatPageList(pages)}, or this can't be ruled out. The whole picture would be removed. Nothing was saved; confirm to remove it.`,
    "PICTURE_WILL_BE_REMOVED",
    pages,
  );

const refusalToFailure = (
  refusal: DocumentRedactionRefusal,
): RedactionApplyFailure => {
  const failure = serviceFailure(
    refusal.status,
    refusal.code ??
      (refusal.status === 403 ? "FORBIDDEN" : "REDACTION_REFUSED"),
    refusal.error,
  );
  return refusal.pages ? { ...failure, pages: refusal.pages } : failure;
};

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Tries for removing a file nobody uses, with a short pause in between. */
const DISCARD_ATTEMPTS = 3;
const DISCARD_PAUSE_MS = 250;

const textCheckUnavailable = () =>
  serviceFailure(
    422,
    "TEXT_CHECK_UNAVAILABLE",
    "The installed document engine cannot check the redacted text, so nothing was saved.",
  );

/**
 * Checks the redacted output: inside each approved region no glyph may
 * remain, visible or hidden. Null when it passes, else the failure.
 */
const checkRedactedText = async (
  provider: TextCheckProvider,
  pdfBytes: ArrayBuffer,
  regions: RedactionArea[],
  timeoutMs: number,
): Promise<ServiceFailure | null> => {
  if (!provider.capabilities.has("page_text") || !provider.pageText) {
    return textCheckUnavailable();
  }
  if (timeoutMs <= 0) {
    return serviceFailure(
      504,
      "TIMEOUT",
      "Checking the redacted text took too long, so nothing was saved.",
    );
  }
  const pageIndexes = [...new Set(regions.map((r) => r.pageIndex))].sort(
    (a, b) => a - b,
  );
  const result = await provider.pageText(pdfBytes, {
    pageIndexes,
    regions: regions.map((region) => ({
      pageIndex: region.pageIndex,
      left: region.left,
      top: region.top,
      width: region.width,
      height: region.height,
    })),
    timeoutMs,
  });
  if (!result.ok) {
    if (result.code === "unsupported_feature") return textCheckUnavailable();
    console.error("[redaction.suggestions] text check failed", {
      code: result.code,
    });
    return serviceFailure(
      502,
      "TEXT_CHECK_FAILED",
      "The redacted file could not be checked, so nothing was saved.",
    );
  }
  const byIndex = new Map(
    result.regions.map((region) => [region.index, region]),
  );
  let readable = 0;
  for (let index = 0; index < regions.length; index += 1) {
    const found = byIndex.get(index);
    if (
      !found ||
      found.failure !== null ||
      found.glyphCount > 0 ||
      found.hiddenGlyphCount > 0 ||
      found.text.trim().length > 0
    ) {
      readable += 1;
    }
  }
  if (readable > 0) {
    return serviceFailure(
      422,
      "TEXT_REMAINS",
      readable === 1
        ? "Text could still be read inside 1 approved region after redaction, so nothing was saved."
        : `Text could still be read inside ${readable} approved regions after redaction, so nothing was saved.`,
    );
  }
  return null;
};

const safeFileSegment = (title: string): string => {
  const cleaned = withoutControlCharacters(title)
    .replace(/[\\/]/g, "-")
    .replace(/\.{2,}/g, ".")
    .trim();
  return ensurePdfFileName(cleaned.length > 0 ? cleaned : "document");
};

const mapReplaceError = (error: unknown): ServiceFailure | null => {
  if (error instanceof Error && error.name === "STORAGE_QUOTA_EXCEEDED") {
    return serviceConflict(
      "Replacing this file would exceed your included storage limit.",
      "STORAGE_LIMIT_EXCEEDED",
    );
  }
  if (error instanceof Error && error.name === "FREE_PLAN_PDF_ONLY") {
    return serviceForbidden(error.message);
  }
  if (error instanceof VersioningPreMutationConflictError) {
    return REFUSALS.DOCUMENT_DELETING();
  }
  if (
    isDocumentVersioningError(error) &&
    (error.code === "document_not_found" ||
      error.code === "document_scope_mismatch")
  ) {
    return serviceNotFound();
  }
  if (isDocumentVersioningError(error) && error.code === "document_moved") {
    return serviceConflict(
      "The document was moved to another folder in the meantime. Try again.",
      "DOCUMENT_MOVED",
    );
  }
  if (isDocumentVersioningError(error) && error.code === "edit_right_lost") {
    return serviceForbidden(
      "You can no longer edit this document, so nothing was saved.",
    );
  }
  // The document's version changed after the check (DK-82 N4).
  if (isDocumentVersioningError(error) && error.code === "version_changed") {
    return REFUSALS.VERSION_CHANGED();
  }
  return null;
};

/**
 * Applies the set's approved suggestions to the document's current version
 * and replaces it with the checked, redacted file. Nothing is saved unless
 * the engine succeeded, no text remains inside any approved region, the
 * person confirmed every whole picture that goes, and the caller may still
 * edit the document.
 */
export const applyRedactionSuggestions = async (
  caller: ServiceCaller,
  input: ApplyRedactionSuggestionsInput,
  deps: RedactionSuggestionsDeps = {},
): Promise<
  | ServiceSuccess<{ applied: AppliedRedactionSuggestions }>
  | RedactionApplyFailure
> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;
  const parsed = applyInputSchema.safeParse(input);
  if (!parsed.success) {
    return serviceInvalidInput("The set or version reference is not valid.");
  }
  const workspaceId = who.workspaceId.toLowerCase();
  const userId = who.userId.toLowerCase();
  const deadline = createOperationDeadline(REDACTION_OPERATION_TIMEOUT_MS);

  const supabase = serviceClientOf(deps);
  let claim: Extract<z.infer<typeof claimAnswerSchema>, { ok: true }>;
  try {
    const { data, error } = await (
      supabase as unknown as SuggestionsClient
    ).rpc("claim_redaction_suggestion_apply", {
      p_user_id: userId,
      p_workspace_id: workspaceId,
      p_set_id: parsed.data.setId.toLowerCase(),
      p_version_ref: parsed.data.versionRef,
    });
    if (error) {
      console.error("[redaction.suggestions] claim failed", { error });
      return serviceServerError("Failed to apply the suggestions.");
    }
    const answer = claimAnswerSchema.safeParse(data);
    if (!answer.success) {
      console.error("[redaction.suggestions] unexpected claim answer");
      return serviceServerError("Failed to apply the suggestions.");
    }
    if (!answer.data.ok) return REFUSALS[answer.data.code]();
    claim = answer.data;
  } catch (error) {
    console.error("[redaction.suggestions] claim failed", { error });
    return serviceServerError("Failed to apply the suggestions.");
  }

  const release = async (applied: boolean, resultVersionRef: string | null) => {
    try {
      const { error } = await (supabase as unknown as SuggestionsClient).rpc(
        "finish_redaction_suggestion_apply",
        {
          p_workspace_id: workspaceId,
          p_set_id: parsed.data.setId.toLowerCase(),
          p_apply_token: claim.applyToken,
          p_applied: applied,
          p_user_id: userId,
          p_result_version_ref: resultVersionRef,
        },
      );
      if (error) {
        console.error("[redaction.suggestions] claim not released", { error });
      }
    } catch (error) {
      console.error("[redaction.suggestions] claim not released", { error });
    }
  };

  let uploaded: { bucket: string; path: string } | null = null;
  /** Deletes the new file, unless a document or a version uses it (DK-82 L3). */
  const discardUpload = async () => {
    if (!uploaded) return;
    const target = uploaded;
    uploaded = null;
    for (let attempt = 1; ; attempt += 1) {
      let problem: unknown;
      try {
        // While this check fails, the file is kept: it may be in use.
        const referenced = await (deps.isReferenced ?? isStoragePathReferenced)(
          { workspaceId, storagePath: target.path },
        );
        if (referenced) return;
        const removed = await (deps.remove ?? deleteMany)({
          keys: [
            {
              logicalBucket:
                target.bucket === DATA_ROOM_STORAGE_BUCKET_NAME
                  ? DATA_ROOM_STORAGE_BUCKET_NAME
                  : STORAGE_BUCKET_NAME,
              path: target.path,
            },
          ],
        });
        if (removed.ok) return;
        problem = { status: removed.status };
      } catch (error) {
        problem = error;
      }
      if (attempt >= DISCARD_ATTEMPTS) {
        console.error("[redaction.suggestions] unused upload not removed", {
          error: problem,
        });
        return;
      }
      await wait(DISCARD_PAUSE_MS * attempt);
    }
  };

  try {
    const regions = redactionAreasSchema.safeParse(
      claim.regions.map((region) => ({
        pageIndex: region.pageIndex,
        left: region.left,
        top: region.top,
        width: region.width,
        height: region.height,
      })),
    );
    if (!regions.success) {
      await release(false, null);
      return serviceInvalidInput(
        "An approved region is outside the page (0 to 100 percent).",
      );
    }

    const hasPermission = deps.hasPermission ?? readCallerPermission;
    const provider = deps.provider ?? documentProcessingProvider;
    const areas = markOfAreas(claim.storagePath, regions.data);
    const { picturesConfirmed, warningsAccepted } = parsed.data;
    const confirmedPages =
      picturesConfirmed?.areas === areas ? picturesConfirmed.pages : [];
    const acceptedWarnings: readonly string[] =
      warningsAccepted?.areas === areas ? warningsAccepted.warnings : [];
    let picturePages: number[] = [];
    // 2. The same server logic as /api/documents/redaction.
    const redacted = await runDocumentRedaction(
      {
        supabase,
        workspaceId,
        documentId: claim.documentId,
        redactions: regions.data,
        deadline,
        canEdit: async (doc) =>
          (await canOnScope(
            who,
            doc.data_room_id ?? null,
            "edit",
            hasPermission,
          )) === true,
        inspectSource: async (doc, pdf) => {
          if (doc.storage_path !== claim.storagePath) {
            const changed = REFUSALS.VERSION_CHANGED();
            return refused(changed.status, changed.message, changed.code);
          }
          picturePages = await findPicturePages(
            provider,
            pdf,
            regions.data,
            () => remainingOperationTimeMs(deadline),
          );
          return covers(confirmedPages, picturePages)
            ? null
            : pictureRefusal(picturePages);
        },
      },
      deps,
    );
    if (!redacted.ok) {
      await release(false, null);
      if (redacted.kind === "refused") {
        const failure = refusalToFailure(redacted);
        return failure.pages ? { ...failure, areas } : failure;
      }
      const publicFailure = toPublicEngineErrorResponse(redacted.failure);
      return serviceFailure(
        publicFailure.status,
        "ENGINE_FAILED",
        `${publicFailure.body.message} Nothing was saved.`,
      );
    }
    const pictures = redacted.overRedactions.filter(
      ({ kind }) => kind === "image_xobject" || kind === "inline_image",
    );
    // The engine can remove part of a picture the check above did not find. The
    // question names the pages of both, so that one yes is enough.
    const allPicturePages = [
      ...new Set([
        ...picturePages,
        ...pictures.map(({ pageIndex }) => pageIndex),
      ]),
    ].sort((first, second) => first - second);
    if (!covers(confirmedPages, allPicturePages)) {
      await release(false, null);
      return {
        ...refusalToFailure(pictureRefusal(allPicturePages)),
        areas,
      };
    }
    // Confirmed pictures are no news; everything else is, in one question.
    const onlyPictures =
      pictures.length > 0 && pictures.length === redacted.overRedactions.length;
    const warnings = redacted.warningCodes.filter(
      (code) => code !== "over_redaction" || !onlyPictures,
    );
    if (!covers(acceptedWarnings, warnings)) {
      await release(false, null);
      return {
        ...serviceConflict(
          `${describeRedactionWarnings(warnings)} Nothing was saved; confirm to save this result anyway.`,
          "REDACTION_WARNING",
        ),
        areas,
        warnings,
      };
    }

    // The bytes that are saved, copied before the engine reads the output
    // again (so a provider that transfers its input cannot empty them).
    const bytes = new Uint8Array(redacted.pdfBytes.slice(0));

    // 3. No readable text may remain inside an approved region.
    const textFailure = await checkRedactedText(
      provider,
      redacted.pdfBytes,
      regions.data,
      remainingOperationTimeMs(deadline),
    );
    if (textFailure) {
      await release(false, null);
      return textFailure;
    }

    // 4. Store the checked output and replace the current file.
    const doc = redacted.document;
    // Looked at once more before a file is stored. The save below decides.
    const before = await loadDocumentScope(
      supabase,
      workspaceId,
      claim.documentId,
    );
    if (!before.ok) {
      await release(false, null);
      return serviceServerError("Failed to apply the suggestions.");
    }
    if (!before.row || before.row.storage_path !== claim.storagePath) {
      await release(false, null);
      return REFUSALS.VERSION_CHANGED();
    }
    if (
      !(await canOnScope(who, before.row.data_room_id, "edit", hasPermission))
    ) {
      await release(false, null);
      return REFUSALS.FORBIDDEN();
    }

    const inRoom = doc.data_room_id !== null;
    const title = safeFileSegment(doc.title ?? "document");
    const storagePath = buildStoragePath({
      assetKind: inRoom ? "data-room-document" : "document",
      workspaceId,
      dataRoomId: doc.data_room_id,
      folderId: doc.folder_id,
      filename: buildUniqueUploadFilename(
        title,
        randomUUID().replace(/-/g, "").slice(0, 16),
      ),
    });
    const bucket = inRoom ? DATA_ROOM_STORAGE_BUCKET_NAME : STORAGE_BUCKET_NAME;
    // Set before the upload: one that fails or times out may still be stored.
    uploaded = { bucket, path: storagePath };
    const put = await (deps.put ?? putBuffer)({
      logicalBucket: bucket,
      path: storagePath,
      body: bytes,
      contentType: "application/pdf",
    });
    if (!put.ok) {
      await discardUpload();
      await release(false, null);
      console.error("[redaction.suggestions] upload failed", {
        status: put.status,
      });
      return serviceFailure(
        503,
        "STORAGE_UNAVAILABLE",
        "File storage is not available, so nothing was saved. Try again shortly.",
      );
    }

    let previousStoragePath: string | null = claim.storagePath;
    try {
      const replaced = await (deps.replace ?? replaceWithVersioning)({
        workspaceId,
        documentId: claim.documentId,
        // Saved only while the checked version is still current: a change
        // after the check fails as out of date (DK-82 N4).
        expectedStoragePath: claim.storagePath,
        // Their edit right is checked in the same transaction.
        editorUserId: userId,
        // A rename or a move made meanwhile stays.
        nameFromCurrent: ensurePdfFileName,
        uploaded: {
          storagePath,
          convertedStoragePath: null,
          conversionStatus: "completed",
          sizeBytes: bytes.byteLength,
          numPages: redacted.pageCount,
          title: ensurePdfFileName(doc.title ?? "document"),
          fileType: "pdf",
          folderId: doc.folder_id,
          dataRoomId: doc.data_room_id,
        },
      });
      previousStoragePath = replaced.previousStoragePath ?? claim.storagePath;
    } catch (error) {
      const mapped = mapReplaceError(error);
      if (mapped) {
        await discardUpload();
        await release(false, null);
        return mapped;
      }
      // Ambiguous: the replacement may have been written.
      const after = await loadDocumentScope(
        supabase,
        workspaceId,
        claim.documentId,
      ).catch(() => ({ ok: false as const }));
      if (!after.ok || after.row?.storage_path !== storagePath) {
        console.error("[redaction.suggestions] replacement failed", { error });
        // With a third file current, ours may have been saved and replaced
        // before its archive row was written, so it is kept (DK-82 L3).
        const notSaved =
          after.ok &&
          (!after.row || after.row.storage_path === claim.storagePath);
        if (notSaved) await discardUpload();
        await release(false, null);
        return serviceServerError("Failed to save the redacted document.");
      }
    }
    uploaded = null;

    // 5. Final: the set is applied; stale derived content goes; the add-on
    // hears `document.redacted`.
    const versionRef = computeVersionRef({
      workspaceId,
      documentId: claim.documentId,
      storagePath,
    });
    await release(true, versionRef);
    await recordDocumentFileChange(
      {
        kind: "redacted",
        workspaceId,
        documentId: claim.documentId,
        dataRoomId: doc.data_room_id,
        previousStoragePath,
        storagePath,
        actor: callerAuditActor(who),
        actorDisplay: callerAuditActorDisplay(who),
      },
      { runAfterResponse: deps.runAfterResponse },
    );

    return serviceOk({
      applied: {
        documentId: claim.documentId,
        versionRef,
        previousVersionRef: computeVersionRef({
          workspaceId,
          documentId: claim.documentId,
          storagePath: claim.storagePath,
        }),
        appliedSuggestions: regions.data.length,
        pageCount: redacted.pageCount,
        warningCodes: redacted.warningCodes,
      },
    });
  } catch (error) {
    await discardUpload();
    await release(false, null);
    const engineFailure = engineFailureSchema.safeParse(error);
    if (engineFailure.success) {
      const publicFailure = toPublicEngineErrorResponse(engineFailure.data);
      return serviceFailure(
        publicFailure.status,
        "ENGINE_FAILED",
        `${publicFailure.body.message} Nothing was saved.`,
      );
    }
    console.error("[redaction.suggestions] apply failed", { error });
    return serviceServerError("Failed to apply the suggestions.");
  }
};
