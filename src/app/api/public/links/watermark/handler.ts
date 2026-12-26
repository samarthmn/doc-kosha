import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  getEmailCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import { verifyVerifiedEmailCookie } from "@/server/cookieHelper";
import {
  resolveRequiredWatermarkDefinition,
  type BrandingRecord,
  type WatermarkDynamicValues,
} from "@/lib/branding";
import type { WatermarkDefinition } from "@/lib/branding";
import { buildWatermarkPayload } from "@/lib/watermarkPayload";
import { extractClientIp } from "@/server/requestIp";
import {
  materializeWatermark,
  type WatermarkTemplateRow,
} from "@/lib/watermarks";
import { BRANDING_ASSETS_BUCKET_NAME } from "@/lib/constants";
import { presignGetObject } from "@/server/storage";
import type { RouteGate } from "@/modules/public-links/server/accessDecision";

const RequestSchema = z.object({
  linkId: z.string().uuid(),
  documentId: z.string().uuid(),
  dataRoomId: z.string().uuid().optional(),
});

export type WatermarkGateInput = {
  req: NextRequest;
  supabase: ReturnType<typeof createSupabaseServiceClient>;
  linkId: string;
  documentId: string;
  dataRoomId?: string;
};

/** The link settings the overlay is built from, on either path. */
export type WatermarkAccess = {
  allowed: true;
  link: {
    workspace_id: string;
    watermark_id?: string | null;
    dynamic_watermark_email?: boolean | null;
    dynamic_watermark_ip?: boolean | null;
    dynamic_watermark_datetime?: boolean | null;
  };
};

export type WatermarkGate = RouteGate<WatermarkGateInput, WatermarkAccess>;

/** `POST /api/public/links/watermark` with the gate stage of either path. */
export const handleWatermark = async (
  req: NextRequest,
  gate: WatermarkGate,
): Promise<Response> => {
  try {
    const body = await req.json();
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }

    const { linkId, documentId, dataRoomId } = parsed.data;
    const resourceType: PublicResourceType = dataRoomId
      ? "data_room"
      : "document";
    const resourceId = dataRoomId ?? documentId;
    const supabase = createSupabaseServiceClient();
    const access = await gate({
      req,
      supabase,
      linkId,
      documentId,
      dataRoomId,
    });
    if (access instanceof Response) return access;
    const { link } = access;

    let definition: WatermarkDefinition | null = null;
    const watermarkId = (link as { watermark_id?: string | null }).watermark_id;
    if (watermarkId) {
      const { data: tplRow } = await supabase
        .from("watermarks" as never)
        .select("*")
        .eq("id", watermarkId)
        .eq("workspace_id", link.workspace_id)
        .maybeSingle();
      const materialized = tplRow
        ? materializeWatermark(tplRow as WatermarkTemplateRow)
        : null;
      if (materialized) {
        definition = {
          ...materialized.definition,
          pattern: materialized.pattern,
          rotationDeg: materialized.rotationDeg,
          xSpacing: materialized.xSpacing,
          ySpacing: materialized.ySpacing,
          mode: materialized.mode,
          imageWidthPt: materialized.imageWidthPt ?? undefined,
          imageHeightPt: materialized.imageHeightPt ?? undefined,
          imagePath: materialized.imageStoragePath ?? undefined,
        };
      } else {
        definition = null;
      }
    } else {
      const { data: brandingRow } = await supabase
        .from("branding")
        .select("*")
        .eq("workspace_id", link.workspace_id)
        .maybeSingle();
      definition = resolveRequiredWatermarkDefinition(
        (brandingRow as BrandingRecord | null) ?? null,
      );
    }
    if (!definition) {
      return NextResponse.json({ apply: false }, { status: 200 });
    }

    let imageSignedUrl: string | null = null;
    if (
      (definition.mode === "image" || definition.mode === "hybrid") &&
      definition.imagePath
    ) {
      try {
        imageSignedUrl = await presignGetObject({
          logicalBucket: BRANDING_ASSETS_BUCKET_NAME,
          path: definition.imagePath,
          expiresInSeconds: 60 * 10,
        });
      } catch {
        imageSignedUrl = null;
      }
    }

    let dynamicValues: WatermarkDynamicValues | undefined;
    if (
      (link as { dynamic_watermark_email?: boolean }).dynamic_watermark_email
    ) {
      dynamicValues = dynamicValues ?? {};
      const emailCookieName = getEmailCookieKey(
        resourceType,
        resourceId,
        linkId,
      );
      const emailCookieValue = req.cookies.get(emailCookieName)?.value;
      const emailPayload = emailCookieValue
        ? verifyVerifiedEmailCookie(emailCookieValue, {
            resourceType,
            resourceId,
            linkId,
          })
        : null;
      if (emailPayload?.email) {
        const rawExpiration = emailPayload.exp;
        const expirationMs =
          typeof rawExpiration === "number"
            ? rawExpiration < 1_000_000_000_000
              ? rawExpiration * 1000
              : rawExpiration
            : null;

        if (expirationMs !== null && expirationMs > Date.now()) {
          dynamicValues.email = emailPayload.email;
        }
      }
    }

    if ((link as { dynamic_watermark_ip?: boolean }).dynamic_watermark_ip) {
      dynamicValues = dynamicValues ?? {};
      const clientIp = extractClientIp(req);
      if (clientIp) {
        dynamicValues.ip = clientIp;
      }
    }

    if (
      (link as { dynamic_watermark_datetime?: boolean })
        .dynamic_watermark_datetime
    ) {
      dynamicValues = dynamicValues ?? {};
      dynamicValues.datetime = new Date();
    }

    return NextResponse.json({
      apply: true,
      definition,
      dynamic: dynamicValues ?? null,
      image_signed_url: imageSignedUrl,
      // The lines a PDF on this link gets burned in; images and video show
      // them on screen (DK-13).
      lines: buildWatermarkPayload(definition, dynamicValues).lines,
    });
  } catch (error) {
    console.error("[public.links.watermark] unexpected error", error);
    return NextResponse.json(
      { error: "Unable to build watermark overlay" },
      { status: 500 },
    );
  }
};
