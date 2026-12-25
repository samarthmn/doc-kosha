import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { sendAppEmail } from "@/server/emailHelper";
import {
  buildNdaSignedOwnerEmail,
  buildNdaSignedViewerEmail,
} from "@/server/emails/templates";
import type { PublicResourceType } from "@/server/cookieConstants";
import { z } from "zod";
import { TrackerResourceType } from "@/lib/analytics/publicTracker";
import { STORAGE_BUCKET_NAME } from "@/lib/constants";
import { deleteObject, putBuffer } from "@/server/storage";
import { finalizeNdaSignature } from "@/modules/nda/server/finalizeSignature";
import { formatNdaRecordedDates } from "@/modules/nda/agreementText";
import { ensurePendingNdaSignatureRecord } from "@/modules/nda/server/signatureRecord";
import {
  parseDocumentArtifactCandidate,
  parseDocumentArtifactCandidateRows,
} from "@/server/documentArtifactCandidate";
import {
  MAX_NDA_SIGNATURE_DATA_URL_LENGTH,
  parseNdaSignatureImageDataUrl,
} from "@/modules/nda/server/signaturePayload";
import type { PublicLanguage } from "@/modules/public-links/types";
import type { RouteGate } from "@/modules/public-links/server/accessDecision";

const SignRequestSchema = z
  .object({
    linkId: z.string().uuid(),
    documentId: z.string().uuid().optional(),
    dataRoomId: z.string().uuid().optional(),
    fullName: z.string().min(1).max(255),
    /**
     * The link's password: it precedes the NDA step on a room link, and on a
     * document link with both an NDA and a password.
     */
    password: z.string().optional(),
    signature: z
      .string()
      .min(1, "Invalid signature")
      .max(MAX_NDA_SIGNATURE_DATA_URL_LENGTH, "Invalid signature"),
  })
  .refine(
    (value) =>
      (value.documentId && !value.dataRoomId) ||
      (!value.documentId && value.dataRoomId),
    {
      message: "Provide exactly one resource identifier",
      path: ["documentId"],
    },
  );

const buildNdaPdfPath = (params: {
  workspaceId: string;
  resourceId: string;
  email: string;
  candidateToken: string;
}): string => {
  const sanitizedEmail = params.email.replace(/[^a-zA-Z0-9]/g, "_");
  const pdfFileName = `nda_${params.resourceId}_${sanitizedEmail}_${params.candidateToken}.pdf`;
  return `workspaces/${params.workspaceId}/ndas/${pdfFileName}`;
};

const listOwnerEmails = async (args: {
  supabase: ReturnType<typeof createSupabaseServiceClient>;
  workspaceId: string;
  signerEmail: string;
}): Promise<string[]> => {
  const { supabase, workspaceId, signerEmail } = args;
  const { data: workspace } = await supabase
    .from("workspaces")
    .select("created_by")
    .eq("id", workspaceId)
    .maybeSingle();

  if (!workspace?.created_by) {
    return [];
  }

  const ownerIds = [workspace.created_by];

  const ownerEmailResults = await Promise.all(
    ownerIds.map(async (ownerId) => {
      try {
        const { data, error: ownerUserError } =
          await supabase.auth.admin.getUserById(ownerId);
        if (ownerUserError) {
          throw ownerUserError;
        }
        return data.user?.email ?? null;
      } catch (ownerErr) {
        console.error(`[NDA Sign] Failed to fetch owner ${ownerId}:`, ownerErr);
        return null;
      }
    }),
  );

  return [
    ...new Set(
      ownerEmailResults.filter(
        (addr): addr is string => Boolean(addr) && addr !== signerEmail,
      ),
    ),
  ];
};

export type NdaSignGateInput = {
  req: NextRequest;
  supabase: ReturnType<typeof createSupabaseServiceClient>;
  linkId: string;
  documentId?: string;
  dataRoomId?: string;
  /** The link's password, when no access cookie proves it. */
  password?: string;
};

/** What the signature is recorded with, on either path. */
export type NdaSignGateAccess = {
  allowed: true;
  link: { workspace_id: string };
  publicLanguage: PublicLanguage;
  email: string;
  ndaTemplateSnapshotHtml: string;
  /** The document's title or the room's name, and its workspace. */
  resource: { title: string | null; workspaceId: string };
};

export type NdaSignGate = RouteGate<NdaSignGateInput, NdaSignGateAccess>;

/** `POST /api/public/links/nda/sign` with the gate stage of either path. */
export const handleNdaSign = async (
  req: NextRequest,
  gate: NdaSignGate,
): Promise<Response> => {
  try {
    const body = await req.json();
    const parsed = SignRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }
    const { linkId, documentId, dataRoomId, fullName, signature, password } =
      parsed.data;
    const resourceType: PublicResourceType = documentId
      ? TrackerResourceType.Document
      : TrackerResourceType.DataRoom;
    const resourceId = documentId ?? (dataRoomId as string);

    try {
      parseNdaSignatureImageDataUrl(signature);
    } catch {
      return NextResponse.json(
        { error: "Invalid signature payload" },
        { status: 400 },
      );
    }

    // Every check runs before anything is stored, drawn or sent.
    const supabase = createSupabaseServiceClient();
    const access = await gate({
      req,
      supabase,
      linkId,
      documentId,
      dataRoomId,
      password,
    });
    if (access instanceof Response) return access;
    const {
      link,
      publicLanguage: locale,
      email,
      ndaTemplateSnapshotHtml,
      resource,
    } = access;

    const { data: workspace } = await supabase
      .from("workspaces")
      .select("name")
      .eq("id", link.workspace_id)
      .maybeSingle();
    const workspaceName = workspace?.name || "The Workspace";

    // Check if already signed (and signed PDF is ready)
    const { data: existing } = await supabase
      .from("nda_signatures")
      .select("id, signed_pdf_path")
      .eq("link_id", linkId)
      .eq("email", email)
      .maybeSingle();
    if (existing?.signed_pdf_path) {
      return NextResponse.json({
        success: true,
        message: "Already signed",
      });
    }

    const resourceTitle =
      resource.title ??
      (resourceType === "document" ? "Document" : "Data room");
    const contextLabel = resourceType === "document" ? "document" : "data room";
    const signedAt = new Date();
    const signedAtIso = signedAt.toISOString();

    let ensuredSignature;
    try {
      ensuredSignature = await ensurePendingNdaSignatureRecord(
        {
          updateExisting: async (input) => {
            const { data, error } = await supabase
              .from("nda_signatures")
              .update({
                workspace_id: input.workspaceId,
                document_id: input.documentId ?? null,
                data_room_id: input.dataRoomId ?? null,
                link_id: input.linkId,
                full_name: input.fullName,
                signed_at: input.signedAtIso,
              })
              .eq("id", input.existingSignatureId)
              .is("signed_pdf_path", null)
              .select("id, signed_at, signed_pdf_path")
              .maybeSingle();

            if (error) {
              console.error("[NDA Sign] Update signature error:", error);
              return null;
            }

            if (data) return data;

            const { data: finalized, error: finalizedError } = await supabase
              .from("nda_signatures")
              .select("id, signed_at, signed_pdf_path")
              .eq("id", input.existingSignatureId)
              .maybeSingle();
            if (finalizedError || !finalized?.signed_pdf_path) {
              console.error(
                "[NDA Sign] Signature changed during refresh:",
                finalizedError,
              );
              return null;
            }

            return finalized;
          },
          insertNew: async (input) => {
            const { data, error } = await supabase
              .from("nda_signatures")
              .insert({
                workspace_id: input.workspaceId,
                document_id: input.documentId ?? null,
                data_room_id: input.dataRoomId ?? null,
                link_id: input.linkId,
                full_name: input.fullName,
                email: input.email,
                signed_at: input.signedAtIso,
                signed_pdf_path: null,
              })
              .select("id, signed_at, signed_pdf_path")
              .single();

            if (error || !data) {
              console.error("[NDA Sign] Insert signature error:", error);
              return null;
            }

            return data;
          },
        },
        {
          existingSignatureId: existing?.id ?? null,
          workspaceId: link.workspace_id,
          documentId: documentId ?? null,
          dataRoomId: dataRoomId ?? null,
          linkId,
          fullName,
          email,
          signedAtIso,
        },
      );
    } catch (error) {
      console.error("[NDA Sign] Upsert error:", error);
      return NextResponse.json(
        { error: "Failed to record signature" },
        { status: 500 },
      );
    }

    if (ensuredSignature.alreadyPublished) {
      return NextResponse.json({
        success: true,
        message: "Already signed",
      });
    }

    const pathToken = randomUUID();
    const candidateToken = documentId ? pathToken : null;
    const candidatePath = documentId
      ? buildNdaPdfPath({
          workspaceId: link.workspace_id,
          resourceId,
          email,
          candidateToken: pathToken,
        })
      : null;

    const finalizeResult = await finalizeNdaSignature(
      {
        uploadPdf: async ({
          workspaceId,
          resourceId,
          email,
          pdfBytes,
          path,
        }) => {
          const pdfPath =
            path ??
            buildNdaPdfPath({
              workspaceId,
              resourceId,
              email,
              candidateToken: randomUUID(),
            });
          const uploadResult = await putBuffer({
            logicalBucket: STORAGE_BUCKET_NAME,
            path: pdfPath,
            body: Buffer.from(pdfBytes),
            contentType: "application/pdf",
          });
          if (!uploadResult.ok) {
            console.error(
              "[NDA Sign] PDF upload failed:",
              uploadResult.message,
            );
          }
          return { path: pdfPath, uploadResult };
        },
        listOutstandingArtifactCandidates: async ({ signatureId }) => {
          const { data } = await supabase
            .from("document_artifact_candidates")
            .select("*")
            .eq("nda_signature_id", signatureId)
            .in("phase", ["registered", "uploading", "cleanup_required"])
            .order("updated_at", { ascending: true })
            .throwOnError();
          return parseDocumentArtifactCandidateRows(data ?? []);
        },
        registerArtifactCandidate: async ({
          candidateToken: token,
          producerToken,
          workspaceId,
          documentId: candidateDocumentId,
          signatureId,
          path,
        }) => {
          const { data } = await supabase
            .rpc("register_document_artifact_candidate", {
              p_candidate_token: token,
              p_workspace_id: workspaceId,
              p_document_id: candidateDocumentId,
              p_artifact_kind: "nda",
              p_producer_token: producerToken,
              p_logical_bucket: STORAGE_BUCKET_NAME,
              p_storage_path: path,
              p_nda_signature_id: signatureId,
            })
            .throwOnError();
          return parseDocumentArtifactCandidate(data);
        },
        beginArtifactUpload: async (token) => {
          const { data } = await supabase
            .rpc("begin_document_artifact_upload", {
              p_candidate_token: token,
            })
            .throwOnError();
          return parseDocumentArtifactCandidate(data);
        },
        finishArtifactUpload: async (token) => {
          const { data } = await supabase
            .rpc("finish_document_artifact_upload", {
              p_candidate_token: token,
            })
            .throwOnError();
          return parseDocumentArtifactCandidate(data);
        },
        readArtifactCandidate: async (token) => {
          const { data } = await supabase
            .rpc("get_document_artifact_candidate", {
              p_candidate_token: token,
            })
            .throwOnError();
          return data == null ? null : parseDocumentArtifactCandidate(data);
        },
        publishNdaCandidate: async (token) => {
          const { data } = await supabase
            .rpc("publish_document_nda_candidate", {
              p_candidate_token: token,
            })
            .throwOnError();
          return parseDocumentArtifactCandidate(data);
        },
        deleteArtifactCandidate: deleteObject,
        acknowledgeArtifactCleanup: async (token) => {
          const { data } = await supabase
            .rpc("acknowledge_document_artifact_cleanup", {
              p_candidate_token: token,
            })
            .throwOnError();
          return parseDocumentArtifactCandidate(data);
        },
        markArtifactCleanupFailed: async ({
          candidateToken: token,
          message,
        }) => {
          const { data } = await supabase
            .rpc("mark_document_artifact_cleanup_failed", {
              p_candidate_token: token,
              p_error: message,
            })
            .throwOnError();
          return parseDocumentArtifactCandidate(data);
        },
        updateSignedPdfPath: async ({ signatureId, pdfPath }) => {
          const { error } = await supabase
            .from("nda_signatures")
            .update({ signed_pdf_path: pdfPath })
            .eq("id", signatureId);

          if (error) {
            console.error(
              "[NDA Sign] Failed to update signature record:",
              error,
            );
            throw new Error("Failed to store signed NDA");
          }
        },
        sendViewerEmail: async ({
          to,
          pdfBytes,
          resourceTitle,
          contextLabel,
          workspaceName,
          locale,
        }) => {
          const viewerEmail = buildNdaSignedViewerEmail({
            resourceTitle,
            contextLabel,
            workspaceName,
            locale,
          });
          await sendAppEmail({
            to,
            subject: viewerEmail.subject,
            html: viewerEmail.html,
            text: viewerEmail.text,
            attachments: [
              {
                filename: "NDA.pdf",
                content: Buffer.from(pdfBytes),
                contentType: "application/pdf",
              },
            ],
          });
        },
        getOwnerEmails: ({ workspaceId, signerEmail }) =>
          listOwnerEmails({ supabase, workspaceId, signerEmail }),
        sendOwnerEmail: async ({
          to,
          pdfBytes,
          resourceTitle,
          contextLabel,
          workspaceName,
          signerName,
          signerEmail,
        }) => {
          const ownerTemplate = buildNdaSignedOwnerEmail({
            resourceTitle,
            contextLabel,
            workspaceName,
            signerName,
            signerEmail,
          });
          await sendAppEmail({
            to,
            subject: ownerTemplate.subject,
            html: ownerTemplate.html,
            text: ownerTemplate.text,
            attachments: [
              {
                filename: "NDA.pdf",
                content: Buffer.from(pdfBytes),
                contentType: "application/pdf",
              },
            ],
          });
        },
      },
      {
        signatureId: ensuredSignature.id,
        workspaceId: link.workspace_id,
        documentId: documentId ?? null,
        resourceId,
        resourceTitle,
        contextLabel,
        workspaceName,
        fullName,
        email,
        signatureDataUrl: signature,
        templateHtml: ndaTemplateSnapshotHtml,
        signedAt: ensuredSignature.signedAt,
        locale,
        candidateToken,
        candidatePath,
      },
    );

    if (!finalizeResult.ok) {
      const status =
        finalizeResult.code === "DELETION_IN_PROGRESS" ||
        finalizeResult.code === "UPLOAD_IN_PROGRESS"
          ? 409
          : finalizeResult.code === "UPLOAD_FAILED" ||
              finalizeResult.code === "CLEANUP_FAILED"
            ? 502
            : 500;
      return NextResponse.json(
        {
          error: finalizeResult.error || "Failed to finalize NDA",
          code: finalizeResult.code,
          retryable: finalizeResult.retryable,
        },
        { status },
      );
    }

    // The PDF above was drawn from `ensuredSignature.signedAt` in `locale`,
    // in this same process; the same calls give the same strings, so the
    // signer's screen shows the dates exactly as the signed PDF does.
    const recorded = formatNdaRecordedDates(ensuredSignature.signedAt, locale);
    return NextResponse.json({
      success: true,
      signed_record: {
        signed_at: recorded.signedAt,
        effective_date: recorded.effectiveDate,
        signed_date_time: recorded.signedDateTime,
      },
    });
  } catch (err) {
    console.error("[NDA Sign API] Error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
};
