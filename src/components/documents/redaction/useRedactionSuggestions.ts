"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { showError } from "@/lib/toast";

// Redaction suggestions of one document, as the redaction page and the review
// dialog of the document's page both use them: what the server answered, and
// the review of one suggestion or of all of one kind. The server checks the
// member's rights, the version and the state of the set on every call.

export type SuggestionState = "pending" | "approved" | "rejected";

export type SuggestionRegion = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type RedactionSuggestion = {
  id: string;
  pageIndex: number;
  region: SuggestionRegion;
  /** What was found, such as "Account number". Equal labels are one kind. */
  label: string;
  state: SuggestionState;
  reviewedAt: string | null;
};

export type RedactionSuggestionSet = {
  id: string;
  documentId: string;
  versionRef: string;
  source: string;
  /** The key the set was submitted with. */
  requestKey: string | null;
  /** Null for a set stored before it was kept. */
  pageCount: number | null;
  /** Zero-based. */
  uncheckedPages: number[];
  createdAt: string;
  appliedAt: string | null;
  appliedVersionRef: string | null;
  applying: boolean;
  outOfDate: boolean;
  suggestions: RedactionSuggestion[];
};

export type RedactionSuggestionsState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      versionRef: string;
      /** The document's current file. Null when it changed during the call. */
      storagePath: string | null;
      /** False on a plan without version history: the old file is deleted. */
      keepsPreviousVersion: boolean;
      /** Newest first. */
      sets: RedactionSuggestionSet[];
    };

type ApiError = {
  error?: string;
  code?: string;
  areas?: string;
  pages?: number[];
  warnings?: string[];
};

export const SUGGESTIONS_PATH = "/api/documents/redaction/suggestions";

/** The server lists at most this many sets of a document, the newest. */
export const LISTED_SETS_MAX = 10;

export const readSuggestionsError = async (
  response: Response,
  fallback: string,
) => {
  const payload = (await response.json().catch(() => null)) as ApiError | null;
  return {
    message: payload?.error || fallback,
    code: payload?.code ?? null,
    areas: payload?.areas ?? "",
    pages: payload?.pages ?? [],
    warnings: payload?.warnings ?? [],
  };
};

/** A set that can still be reviewed and applied. */
export const isActionableSet = (set: RedactionSuggestionSet): boolean =>
  !set.outOfDate && set.appliedAt === null && !set.applying;

/** The suggestions of one set by kind, in the order the kinds first appear. */
export const groupByKind = (
  suggestions: readonly RedactionSuggestion[],
): { label: string; suggestions: RedactionSuggestion[] }[] => {
  const kinds = new Map<string, RedactionSuggestion[]>();
  for (const suggestion of suggestions) {
    const same = kinds.get(suggestion.label);
    if (same) same.push(suggestion);
    else kinds.set(suggestion.label, [suggestion]);
  }
  return [...kinds].map(([label, same]) => ({ label, suggestions: same }));
};

type ReviewRequest =
  | { action: "review"; suggestionId: string }
  | { action: "review-kind"; setId: string; label: string };

const LOADING: RedactionSuggestionsState = { kind: "loading" };

/**
 * Loads a document's suggestion sets and reviews them. The screen that draws
 * the document owns the state, so it can draw the regions on the pages.
 */
export const useRedactionSuggestions = (params: {
  workspaceId: string;
  documentId: string;
  enabled: boolean;
  /** Another value reads everything again; the answer before is not shown. */
  readKey?: string;
  /** Runs before each read, for example to bring the shown file up to date. */
  beforeLoad?: () => Promise<void>;
  /** False when the screen shows `reviewError` itself. */
  toastErrors?: boolean;
}) => {
  const {
    workspaceId,
    documentId,
    enabled,
    readKey = "",
    beforeLoad,
    toastErrors = true,
  } = params;
  const [answer, setAnswer] = useState<{
    readKey: string;
    state: RedactionSuggestionsState;
  }>({ readKey, state: LOADING });
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [reviewError, setReviewError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const reviewQueueRef = useRef<Promise<void>>(Promise.resolve());

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    const finish = (state: RedactionSuggestionsState) => {
      if (request === requestRef.current) setAnswer({ readKey, state });
    };
    setAnswer((previous) =>
      previous.readKey === readKey && previous.state.kind === "ready"
        ? previous
        : { readKey, state: LOADING },
    );
    try {
      await beforeLoad?.();
      const query = new URLSearchParams({ workspaceId, documentId });
      const response = await fetch(`${SUGGESTIONS_PATH}?${query}`, {
        credentials: "include",
        cache: "no-store",
      });
      if (!response.ok) {
        const failure = await readSuggestionsError(
          response,
          "The suggestions could not be loaded.",
        );
        finish({ kind: "error", message: failure.message });
        return;
      }
      const payload = (await response.json()) as Omit<
        Extract<RedactionSuggestionsState, { kind: "ready" }>,
        "kind"
      >;
      finish({
        kind: "ready",
        versionRef: payload.versionRef,
        storagePath: payload.storagePath,
        keepsPreviousVersion: payload.keepsPreviousVersion,
        sets: payload.sets,
      });
    } catch {
      finish({
        kind: "error",
        message: "The suggestions could not be loaded. Check your connection.",
      });
    }
  }, [beforeLoad, documentId, readKey, workspaceId]);

  useEffect(() => {
    if (!enabled) return;
    void load();
  }, [enabled, load]);

  const send = useCallback(
    (
      ids: readonly string[],
      request: ReviewRequest,
      next: SuggestionState,
    ): Promise<void> => {
      setPendingIds((previous) => new Set([...previous, ...ids]));
      setReviewError(null);
      const fail = (message: string) => {
        setReviewError(message);
        if (toastErrors) showError(message);
      };
      const run = async (): Promise<void> => {
        try {
          const response = await fetch(SUGGESTIONS_PATH, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ ...request, workspaceId, state: next }),
          });
          if (!response.ok) {
            const failure = await readSuggestionsError(
              response,
              "The review could not be saved.",
            );
            fail(failure.message);
            if (
              failure.code === "VERSION_CHANGED" ||
              failure.code === "SUGGESTIONS_APPLIED" ||
              failure.code === "SUGGESTIONS_BUSY"
            ) {
              void load();
            }
            return;
          }
          const payload = (await response.json()) as {
            set: RedactionSuggestionSet;
          };
          setAnswer((previous) =>
            previous.state.kind === "ready"
              ? {
                  ...previous,
                  state: {
                    ...previous.state,
                    sets: previous.state.sets.map((set) =>
                      set.id === payload.set.id ? payload.set : set,
                    ),
                  },
                }
              : previous,
          );
        } catch {
          fail("The review could not be saved. Check your connection.");
        } finally {
          setPendingIds((previous) => {
            const nextIds = new Set(previous);
            ids.forEach((id) => nextIds.delete(id));
            return nextIds;
          });
        }
      };
      // One after the other: each answer is the whole set, so an older answer
      // that arrives last would hide a newer review.
      const done = reviewQueueRef.current.then(run);
      reviewQueueRef.current = done;
      return done;
    },
    [load, toastErrors, workspaceId],
  );

  const review = useCallback(
    (suggestionId: string, next: SuggestionState): Promise<void> =>
      send([suggestionId], { action: "review", suggestionId }, next),
    [send],
  );

  /** Every suggestion of the set with this label, in one step. */
  const reviewKind = useCallback(
    (
      set: RedactionSuggestionSet,
      label: string,
      next: SuggestionState,
    ): Promise<void> =>
      send(
        set.suggestions
          .filter((suggestion) => suggestion.label === label)
          .map((suggestion) => suggestion.id),
        { action: "review-kind", setId: set.id, label },
        next,
      ),
    [send],
  );

  return {
    state: answer.readKey === readKey ? answer.state : LOADING,
    reload: load,
    review,
    reviewKind,
    pendingIds,
    reviewError,
  };
};

export type RedactionSuggestionsController = ReturnType<
  typeof useRedactionSuggestions
>;
