import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { createSupabaseServerClient } from "@/lib/supabase/serverClient";
import { getWorkspaceVersionPolicy } from "@/modules/document-versioning";
import {
  applyRedactionSuggestions,
  listRedactionSuggestions,
  reviewRedactionSuggestion,
  reviewRedactionSuggestionKind,
  submitRedactionSuggestions,
  type RedactionApplyFailure,
} from "@/modules/documents/server/redactionSuggestions";
import {
  memberCallerFromSessionUser,
  type ServiceCaller,
} from "@/server/serviceCaller";

// Redaction suggestions for the signed-in member (Pre-AI item 21).
//
// GET  ?workspaceId&documentId            list the document's sets, with the
//                                          file they are compared with and
//                                          whether the plan keeps the previous
//                                          version of a replaced file
// POST { action: "submit", ... }           store a synthetic set (testing;
//                                          editors only)
// POST { action: "review", ... }           approve, reject or reset one
// POST { action: "review-kind", ... }      the same for all of one kind (label)
//                                          in one set
// POST { action: "apply", ... }            apply the approved suggestions;
//                                          409 PICTURE_WILL_BE_REMOVED with
//                                          `areas` and zero-based `pages`, or
//                                          409 REDACTION_WARNING with `areas`
//                                          and `warnings`, until the yes to it
//                                          names the same
//
// The service checks the member's rights on every call.

const NO_STORE = { "Cache-Control": "private, no-store" } as const;

const listQuerySchema = z.object({
  workspaceId: z.string().uuid(),
  documentId: z.string().uuid(),
});

const regionSchema = z.object({
  left: z.number(),
  top: z.number(),
  width: z.number(),
  height: z.number(),
});

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("submit"),
    workspaceId: z.string().uuid(),
    documentId: z.string().uuid(),
    versionRef: z.string().max(64),
    requestKey: z.string().max(200).optional(),
    suggestions: z
      .array(
        z.object({
          pageIndex: z.number(),
          region: regionSchema,
          label: z.string().max(500),
        }),
      )
      .max(800),
    uncheckedPages: z.array(z.number()).max(100_000).optional(),
  }),
  z.object({
    action: z.literal("review"),
    workspaceId: z.string().uuid(),
    suggestionId: z.string().uuid(),
    state: z.enum(["pending", "approved", "rejected"]),
  }),
  z.object({
    action: z.literal("review-kind"),
    workspaceId: z.string().uuid(),
    setId: z.string().uuid(),
    label: z.string().min(1).max(500),
    state: z.enum(["pending", "approved", "rejected"]),
  }),
  z.object({
    action: z.literal("apply"),
    workspaceId: z.string().uuid(),
    setId: z.string().uuid(),
    versionRef: z.string().max(64),
    // A page from before these had names sends other fields, which count as no
    // yes at all: it is asked again.
    picturesConfirmed: z
      .object({ areas: z.string(), pages: z.array(z.number()) })
      .optional(),
    warningsAccepted: z
      .object({ areas: z.string(), warnings: z.array(z.string()) })
      .optional(),
  }),
]);

const failureResponse = (failure: RedactionApplyFailure) =>
  NextResponse.json(
    {
      error: failure.message,
      code: failure.code,
      ...(failure.areas ? { areas: failure.areas } : {}),
      ...(failure.pages ? { pages: failure.pages } : {}),
      ...(failure.warnings ? { warnings: failure.warnings } : {}),
    },
    { status: failure.status, headers: NO_STORE },
  );

const sessionCaller = async (
  workspaceId: string,
): Promise<ServiceCaller | null> => {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return memberCallerFromSessionUser(workspaceId, user);
};

const unauthorized = () =>
  NextResponse.json(
    { error: "Unauthorized", code: "UNAUTHORIZED" },
    { status: 401, headers: NO_STORE },
  );

export async function GET(req: NextRequest) {
  try {
    const parsed = listQuerySchema.safeParse({
      workspaceId: req.nextUrl.searchParams.get("workspaceId"),
      documentId: req.nextUrl.searchParams.get("documentId"),
    });
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request", code: "INVALID_INPUT" },
        { status: 400, headers: NO_STORE },
      );
    }
    const caller = await sessionCaller(parsed.data.workspaceId);
    if (!caller) return unauthorized();

    const result = await listRedactionSuggestions(caller, {
      documentId: parsed.data.documentId,
    });
    if (!result.ok) return failureResponse(result);
    const { keepsPreviousVersion } = await getWorkspaceVersionPolicy(
      parsed.data.workspaceId,
    );
    return NextResponse.json(
      {
        versionRef: result.versionRef,
        storagePath: result.storagePath,
        keepsPreviousVersion,
        sets: result.sets,
      },
      { headers: NO_STORE },
    );
  } catch (error) {
    console.error("[documents.redaction.suggestions][GET] error", error);
    return NextResponse.json(
      { error: "Server error", code: "SERVER_ERROR" },
      { status: 500, headers: NO_STORE },
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const json = await req.json().catch(() => null);
    const parsed = bodySchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request", code: "INVALID_INPUT" },
        { status: 400, headers: NO_STORE },
      );
    }
    const body = parsed.data;
    const caller = await sessionCaller(body.workspaceId);
    if (!caller) return unauthorized();

    switch (body.action) {
      case "submit": {
        const result = await submitRedactionSuggestions(caller, {
          documentId: body.documentId,
          versionRef: body.versionRef,
          suggestions: body.suggestions,
          uncheckedPages: body.uncheckedPages,
          requestKey: body.requestKey,
          source: "synthetic",
        });
        if (!result.ok) return failureResponse(result);
        return NextResponse.json(
          {
            setId: result.setId,
            versionRef: result.versionRef,
            suggestions: result.suggestions,
            replayed: result.replayed,
          },
          { status: result.replayed ? 200 : 201, headers: NO_STORE },
        );
      }
      case "review": {
        const result = await reviewRedactionSuggestion(caller, {
          suggestionId: body.suggestionId,
          state: body.state,
        });
        if (!result.ok) return failureResponse(result);
        return NextResponse.json({ set: result.set }, { headers: NO_STORE });
      }
      case "review-kind": {
        const result = await reviewRedactionSuggestionKind(caller, {
          setId: body.setId,
          label: body.label,
          state: body.state,
        });
        if (!result.ok) return failureResponse(result);
        return NextResponse.json({ set: result.set }, { headers: NO_STORE });
      }
      case "apply": {
        const result = await applyRedactionSuggestions(
          caller,
          {
            setId: body.setId,
            versionRef: body.versionRef,
            picturesConfirmed: body.picturesConfirmed,
            warningsAccepted: body.warningsAccepted,
          },
          { runAfterResponse: after },
        );
        if (!result.ok) return failureResponse(result);
        return NextResponse.json(
          { applied: result.applied },
          { headers: NO_STORE },
        );
      }
    }
  } catch (error) {
    console.error("[documents.redaction.suggestions][POST] error", error);
    return NextResponse.json(
      { error: "Server error", code: "SERVER_ERROR" },
      { status: 500, headers: NO_STORE },
    );
  }
}
