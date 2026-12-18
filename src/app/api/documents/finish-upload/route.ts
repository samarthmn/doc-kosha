import { after, NextResponse, type NextRequest } from "next/server";
import { finishDocumentUpload } from "@/modules/documents/server/finishUpload";

// The conversion starts after the response; keep the invocation above the
// in-process conversion deadline, like `/api/convert/document`.
export const maxDuration = 180;

/**
 * Finishes an uploaded document on the server (Sprint 3, task 12): verifies
 * the upload and records the document. Answers 409
 * `UPLOAD_FINISH_CLIENT_MODE` while `UPLOAD_FINISH_MODE=client`.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const result = await finishDocumentUpload(body, {
      runAfterResponse: (task) => after(task),
    });
    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    console.error("[documents.finish-upload] unexpected error", error);
    return NextResponse.json(
      { error: "Server error", code: "UPLOAD_FINISH_FAILED", retryable: true },
      { status: 500 },
    );
  }
}
