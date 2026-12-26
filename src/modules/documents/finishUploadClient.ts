// Browser side of server-finished uploads (Sprint 3, task 12).
//
// After the bytes are stored, the browser asks `/api/documents/finish-upload`
// to verify the upload and record the document. While the server runs with
// `UPLOAD_FINISH_MODE=client` it answers 409 `UPLOAD_FINISH_CLIENT_MODE`
// before touching anything, and the caller then runs its previous path.

const FINISH_UPLOAD_ENDPOINT = "/api/documents/finish-upload";
const CLIENT_MODE_CODE = "UPLOAD_FINISH_CLIENT_MODE";

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

type ServerUploadFinish =
  | {
      kind: "finished";
      documentId: string;
      replaced: boolean;
      repeated: boolean;
      conversionStarted: boolean;
    }
  /** The server runs the previous browser path: run it. */
  | { kind: "client-mode" }
  | {
      kind: "failed";
      status: number | null;
      code: string | null;
      message: string;
      /** True when the server kept the object (it may still finish later). */
      retryable: boolean;
    };

type FinishResponseBody = {
  ok?: boolean;
  document?: { id?: string };
  replaced?: boolean;
  repeated?: boolean;
  conversionStarted?: boolean;
  error?: string;
  code?: string;
  retryable?: boolean;
};

const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/**
 * Asks the server to finish an upload. Retries a finish that is still in
 * progress elsewhere or failed transiently (the server keeps the object in
 * those cases), up to three times.
 */
export const requestServerUploadFinish = async (params: {
  workspaceId: string;
  storagePath: string;
  intentToken: string | null | undefined;
  purpose?: "upload" | "redaction";
  numPages?: number | null;
  /** The file a redaction was made from. Required for `redaction`. */
  expectedStoragePath?: string;
  signal?: AbortSignal;
}): Promise<ServerUploadFinish> => {
  const body = JSON.stringify({
    workspaceId: params.workspaceId,
    storagePath: params.storagePath,
    intentToken: params.intentToken ?? "",
    purpose: params.purpose ?? "upload",
    numPages: params.numPages ?? null,
    expectedStoragePath: params.expectedStoragePath,
  });

  let last: ServerUploadFinish = {
    kind: "failed",
    status: null,
    code: null,
    message: "Failed to finish upload",
    retryable: true,
  };

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) {
      await wait(RETRY_DELAYS_MS[attempt - 1] ?? 4_000, params.signal);
      if (params.signal?.aborted) return last;
    }

    let response: Response;
    try {
      response = await fetch(FINISH_UPLOAD_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        signal: params.signal,
        body,
      });
    } catch {
      if (params.signal?.aborted) return last;
      last = {
        kind: "failed",
        status: null,
        code: null,
        message: "Network error while finishing the upload",
        retryable: true,
      };
      continue;
    }

    const payload = (await response
      .json()
      .catch(() => null)) as FinishResponseBody | null;

    if (response.ok && payload?.ok && payload.document?.id) {
      return {
        kind: "finished",
        documentId: payload.document.id,
        replaced: Boolean(payload.replaced),
        repeated: Boolean(payload.repeated),
        conversionStarted: Boolean(payload.conversionStarted),
      };
    }

    if (response.status === 409 && payload?.code === CLIENT_MODE_CODE) {
      return { kind: "client-mode" };
    }

    last = {
      kind: "failed",
      status: response.status,
      code: payload?.code ?? null,
      message: payload?.error ?? `Failed to finish upload (${response.status})`,
      retryable: Boolean(payload?.retryable),
    };
    if (!last.retryable) return last;
  }

  return last;
};
