import { NextRequest, NextResponse } from "next/server";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { z } from "zod";
import type { PublicLanguage } from "@/modules/public-links/types";
import type { RouteGate } from "@/modules/public-links/server/accessDecision";

const StatusRequestSchema = z
  .object({
    linkId: z.string().uuid(),
    documentId: z.string().uuid().optional(),
    dataRoomId: z.string().uuid().optional(),
  })
  .refine(
    (value) =>
      (value.documentId && !value.dataRoomId) ||
      (!value.documentId && value.dataRoomId),
    { message: "Provide exactly one resource id", path: ["documentId"] },
  );

export type NdaStatusGateInput = {
  req: NextRequest;
  supabase: ReturnType<typeof createSupabaseServiceClient>;
  linkId: string;
  documentId?: string;
  dataRoomId?: string;
};

/** What the status answer is built from, on either path. */
export type NdaStatusGateAccess = {
  allowed: true;
  publicLanguage: PublicLanguage;
  /** The email the verified-email cookie holds. */
  email: string;
};

export type NdaStatusGate = RouteGate<NdaStatusGateInput, NdaStatusGateAccess>;

/** `POST /api/public/links/nda/status` with the gate stage of either path. */
export const handleNdaStatus = async (
  req: NextRequest,
  gate: NdaStatusGate,
): Promise<Response> => {
  try {
    const body = await req.json();
    const parsed = StatusRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }
    const { linkId, documentId, dataRoomId } = parsed.data;

    const supabase = createSupabaseServiceClient();
    const access = await gate({
      req,
      supabase,
      linkId,
      documentId,
      dataRoomId,
    });
    if (access instanceof Response) return access;
    const { publicLanguage: locale, email } = access;

    // Check if NDA signature exists for this resource+email
    const { data: sig } = await supabase
      .from("nda_signatures")
      .select("id, signed_pdf_path")
      .eq("link_id", linkId)
      .eq("email", email)
      .maybeSingle();

    return NextResponse.json({
      hasSigned: Boolean(sig?.signed_pdf_path),
      signatureRecorded: Boolean(sig),
      pdfReady: Boolean(sig?.signed_pdf_path),
      email,
      public_language: locale,
    });
  } catch (err) {
    console.error("[NDA Status API] Error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
};
