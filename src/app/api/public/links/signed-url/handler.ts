import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { PUBLIC_DOWNLOAD_OPERATION_TIMEOUT_MS } from "@/lib/constants";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { presignGetObject } from "@/server/storage";
import {
  evaluateWorkspaceBandwidthLimit,
  trackWorkspaceBandwidth,
} from "@/server/workspaceUsage";
import { resolvePublicDirectAsset } from "@/server/publicDirectAsset";
import { createOperationDeadline } from "@/server/operationDeadline";
import {
  engineFailureSchema,
  toPublicEngineErrorResponse,
} from "@/server/engineErrors";
import { signLinkAccessCookie } from "@/server/linkAccessCookie";
import type {
  PublicLinkDocumentRow,
  PublicLinkRow,
  PublicLinkViewer,
  RouteGate,
} from "@/modules/public-links/server/accessDecision";

const RequestSchema = z.object({
  linkId: z.string().uuid(),
  documentId: z.string().uuid(),
  dataRoomId: z.string().uuid().optional(),
  variant: z.enum(["original", "converted"]),
});

const createBandwidthLimitResponse = () =>
  NextResponse.json(
    { error: "Bandwidth limit reached", code: "BANDWIDTH_LIMIT_REACHED" },
    { status: 403 },
  );

export type SignedUrlGateInput = {
  req: NextRequest;
  supabase: ReturnType<typeof createSupabaseServiceClient>;
  linkId: string;
  documentId: string;
  dataRoomId?: string;
};

/** What the URL is signed from, on either path. */
export type SignedUrlAccess = {
  allowed: true;
  link: Pick<PublicLinkRow, "workspace_id" | "password_hash">;
  document: Pick<
    PublicLinkDocumentRow,
    | "id"
    | "storage_path"
    | "converted_storage_path"
    | "conversion_status"
    | "workspace_id"
    | "data_room_id"
    | "folder_id"
    | "size_bytes"
    | "file_type"
  >;
  viewer: PublicLinkViewer;
};

export type SignedUrlGate = RouteGate<SignedUrlGateInput, SignedUrlAccess>;

/** `POST /api/public/links/signed-url` with the gate stage of either path. */
export const handleSignedUrl = async (
  req: NextRequest,
  gate: SignedUrlGate,
): Promise<Response> => {
  const deadline = createOperationDeadline(
    PUBLIC_DOWNLOAD_OPERATION_TIMEOUT_MS,
  );
  try {
    const body = await req.json();
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }

    const { linkId, documentId, dataRoomId, variant } = parsed.data;
    const supabase = createSupabaseServiceClient();
    const access = await gate({
      req,
      supabase,
      linkId,
      documentId,
      dataRoomId,
    });
    if (access instanceof Response) return access;
    const {
      link,
      document: doc,
      viewer: { resourceType, resourceId, accessCookieName, verifiedEmail },
    } = access;

    const directAsset = await resolvePublicDirectAsset({
      client: supabase,
      document: doc,
      requestedVariant: variant,
      fallbackWorkspaceId: link.workspace_id,
      deadlineAt: deadline.deadlineAt,
    });

    if (!directAsset) {
      return NextResponse.json(
        { error: "File not available" },
        { status: 404 },
      );
    }

    const targetWorkspaceId = doc.workspace_id ?? link.workspace_id;
    const directDeliveryBytes = directAsset.document.size_bytes ?? 0;
    const bandwidthEvaluation = await evaluateWorkspaceBandwidthLimit(
      targetWorkspaceId,
      directDeliveryBytes,
    );
    if (bandwidthEvaluation.shouldBlock) {
      return createBandwidthLimitResponse();
    }

    let signedUrl: string;
    try {
      signedUrl = await presignGetObject({
        logicalBucket: directAsset.logicalBucket,
        path: directAsset.path,
        expiresInSeconds: 10 * 60,
      });
    } catch (signError) {
      console.error("[Signed URL] Failed", signError);
      return NextResponse.json(
        { error: "Unable to sign file" },
        { status: 500 },
      );
    }

    const response = NextResponse.json({
      url: signedUrl,
      variant: directAsset.variant,
      email: verifiedEmail,
    });
    void trackWorkspaceBandwidth(targetWorkspaceId, directDeliveryBytes, 0, {
      r2ClassBOps: 1,
    });
    const refreshedAccessValue = signLinkAccessCookie({
      resourceType,
      resourceId,
      linkId,
      passwordHash: link.password_hash,
    });
    response.cookies.set(accessCookieName, refreshedAccessValue, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 60 * 60,
      path: "/",
    });

    return response;
  } catch (err) {
    const parsedFailure = engineFailureSchema.safeParse(err);
    if (parsedFailure.success) {
      const publicFailure = toPublicEngineErrorResponse(parsedFailure.data);
      return NextResponse.json(publicFailure.body, {
        status: publicFailure.status,
      });
    }
    console.error("[Signed URL API] Error", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
};
