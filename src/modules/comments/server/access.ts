import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  readLinkCommentsVisibility,
  type CommentsVisibility,
} from "@/lib/commentsVisibility";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  decidePublicLinkAccess,
  type CommentOperation,
} from "@/modules/public-links/server/accessDecision";
import { CommentsApiError, linkNotFound } from "./errors";
import { legacyCommentsAccess } from "./legacyAccess";
import { viewerPartyKey } from "./party";

/**
 * Access for the six public comment operations. `shared` (default) asks the
 * shared public-link decision (`decidePublicLinkAccess<"comments.x">`, gates
 * in `COMMENT_GATES`); `legacy` runs the comment routes' previous gates
 * (`legacyAccess.ts`). Both paths run variant (a): after the allow list, the
 * verified email where the link requires one, then the NDA signature with a
 * ready PDF, then the room status. See `testing-docs/public-route-gates.md`.
 */

export type CommentsLink = {
  id: string;
  workspace_id: string;
  document_id: string | null;
  data_room_id: string | null;
};

export type CommentsAccessContext = {
  link: CommentsLink;
  documentId: string;
  /** Normalised through the allow list; null when the viewer is unverified. */
  verifiedEmail: string | null;
  /** The link's option now; a thread keeps the mode it was created in. */
  commentsVisibility: CommentsVisibility;
  /** The viewer's party on this link; null when unverified. */
  partyKey: string | null;
};

const sharedCommentsAccess = async (
  req: NextRequest,
  operation: CommentOperation,
  params: { linkId: string; documentId: string },
) => {
  const decision = await decidePublicLinkAccess<CommentOperation>({
    operation,
    request: req,
    linkId: params.linkId,
    documentId: params.documentId,
  });
  if (!decision.allowed) {
    throw new CommentsApiError(
      decision.status,
      decision.code ?? "UNKNOWN",
      decision.error ?? "Comments request refused",
    );
  }
  return {
    link: decision.link,
    documentId: decision.documentId,
    verifiedEmail: decision.verifiedEmail,
  };
};

/** Runs the operation's gates on the configured path, or throws the answer. */
export const ensureCommentsAccess = async (
  req: NextRequest,
  operation: CommentOperation,
  params: { linkId: string; documentId: string },
): Promise<CommentsAccessContext> => {
  const access = usesSharedPublicLinkAccessDecision()
    ? await sharedCommentsAccess(req, operation, params)
    : await legacyCommentsAccess(req, params);
  return {
    link: {
      id: access.link.id,
      workspace_id: access.link.workspace_id,
      document_id: access.link.document_id,
      data_room_id: access.link.data_room_id,
    },
    documentId: access.documentId,
    verifiedEmail: access.verifiedEmail,
    commentsVisibility: readLinkCommentsVisibility(access.link),
    partyKey: viewerPartyKey(access.link.id, access.verifiedEmail),
  };
};

/**
 * The document a comment link shares, for the operations that name only a
 * thread or a comment. Comments exist on document links only, so the gates
 * run on the link's own document before any thread or comment is looked up:
 * a request without access learns nothing about which ids exist.
 */
export const loadCommentLinkDocumentId = async (
  linkId: string,
): Promise<string> => {
  const supabase = createSupabaseServiceClient();
  const { data, error } = await supabase
    .from("links")
    .select("document_id")
    .eq("id", linkId)
    .maybeSingle();
  if (error || !data?.document_id) {
    throw linkNotFound();
  }
  return data.document_id;
};
