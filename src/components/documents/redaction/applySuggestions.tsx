"use client";

import React, { useCallback, useRef, useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { describeUncheckedCount } from "@/components/documents/redaction/UncheckedPagesNote";
import {
  readSuggestionsError,
  SUGGESTIONS_PATH,
  type RedactionSuggestionSet,
} from "@/components/documents/redaction/useRedactionSuggestions";
import { showError } from "@/lib/toast";
import { formatPageList } from "@/modules/documents/pageList";

// Applying the approved suggestions of one set, with every question before
// the server saves. Only approved regions are applied, on the server, through
// the same redaction engine as the studio, and the server refuses to save a
// result in which text is still readable inside an approved region. A region
// that touches a picture removes all of it, so the server first asks to
// confirm that. The redaction page and the review dialog share all of it.

/**
 * What the person has confirmed so far, each as the question named it. The
 * server compares it with what it would ask now.
 */
type ApplyConsent = {
  picturesConfirmed?: { areas: string; pages: number[] };
  warningsAccepted?: { areas: string; warnings: string[] };
};

/** `areas` stands for the file and the approved areas the question is about. */
type Asked = { areas: string } & (
  | { kind: "warning"; message: string; warnings: string[] }
  | { kind: "pictures"; pages: number[] }
);

type ApplyOutcome = { kind: "applied" } | Asked | { kind: "failed" };

/** A question the server asked before it saves. */
type ApplyQuestion = Asked & {
  set: RedactionSuggestionSet;
  consent: ApplyConsent;
  /** The approved areas are not the ones of the question before. */
  areasChanged: boolean;
};

/** The question before applying: what happens to the file it replaces. */
export const describeSuggestionsApply = (
  keepsPreviousVersion: boolean,
): string =>
  [
    "The approved regions are removed from the PDF and the redacted file replaces the current document.",
    keepsPreviousVersion
      ? "The previous file stays in version history."
      : "Your plan has no version history, so the previous file is deleted and this can't be undone.",
    "Nothing is saved if any text can still be read inside an approved region.",
  ].join(" ");

/** The question before a whole picture goes. */
export const describePictureRemoval = (pages: readonly number[]): string =>
  [
    `An approved region touches a picture on ${formatPageList(pages) || "a page"}, or this can't be ruled out.`,
    "A picture can't be cut: all of it is removed, also the part outside the region.",
    "Nothing has been saved yet.",
  ].join(" ");

/** Asks, applies, and keeps what went wrong. Draw `ApplySuggestionsQuestions`. */
export const useApplySuggestions = ({
  workspaceId,
  reload,
  onApplied,
  toastErrors = true,
}: {
  workspaceId: string;
  reload: () => Promise<void>;
  onApplied: (set: RedactionSuggestionSet) => void;
  /** False when the screen shows `applyError` itself. */
  toastErrors?: boolean;
}) => {
  const [confirmSet, setConfirmSet] = useState<RedactionSuggestionSet | null>(
    null,
  );
  // The question stays while its dialog closes, so its words do not change.
  const [question, setQuestion] = useState<ApplyQuestion | null>(null);
  const [isQuestionOpen, setIsQuestionOpen] = useState(false);
  const [applyingSetId, setApplyingSetId] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const applyButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const askedSetIdRef = useRef<string | null>(null);

  // The dialogs open without a trigger, so closing one has no button to give
  // the focus back to.
  const returnFocusToApply = useCallback((event: Event) => {
    const button = askedSetIdRef.current
      ? applyButtonRefs.current.get(askedSetIdRef.current)
      : undefined;
    if (!button) return;
    event.preventDefault();
    button.focus();
  }, []);

  /** The ref of a set's apply button. */
  const setApplyButton = useCallback(
    (setId: string, element: HTMLButtonElement | null) => {
      if (element) applyButtonRefs.current.set(setId, element);
      else applyButtonRefs.current.delete(setId);
    },
    [],
  );

  const askToApply = useCallback((set: RedactionSuggestionSet) => {
    askedSetIdRef.current = set.id;
    setConfirmSet(set);
  }, []);

  const apply = useCallback(
    async (
      set: RedactionSuggestionSet,
      consent: ApplyConsent,
    ): Promise<ApplyOutcome> => {
      setApplyingSetId(set.id);
      setApplyError(null);
      const fail = (message: string): ApplyOutcome => {
        setApplyError(message);
        if (toastErrors) showError(message);
        void reload();
        return { kind: "failed" };
      };
      try {
        const response = await fetch(SUGGESTIONS_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            action: "apply",
            workspaceId,
            setId: set.id,
            versionRef: set.versionRef,
            ...consent,
          }),
        });
        if (!response.ok) {
          const failure = await readSuggestionsError(
            response,
            "The suggestions could not be applied. Nothing was saved.",
          );
          if (failure.code === "REDACTION_WARNING") {
            return {
              kind: "warning",
              areas: failure.areas,
              message: failure.message,
              warnings: failure.warnings,
            };
          }
          if (failure.code === "PICTURE_WILL_BE_REMOVED") {
            return {
              kind: "pictures",
              areas: failure.areas,
              pages: failure.pages,
            };
          }
          return fail(failure.message);
        }
        onApplied(set);
        return { kind: "applied" };
      } catch {
        return fail(
          "The connection was lost, so it is not certain whether the redacted document was saved. Reload the page to see.",
        );
      } finally {
        setApplyingSetId(null);
      }
    },
    [onApplied, reload, toastErrors, workspaceId],
  );

  const runApply = useCallback(
    async (set: RedactionSuggestionSet, consent: ApplyConsent) => {
      const outcome = await apply(set, consent);
      if (outcome.kind === "warning" || outcome.kind === "pictures") {
        const areasChanged = [
          consent.picturesConfirmed,
          consent.warningsAccepted,
        ].some((yes) => yes !== undefined && yes.areas !== outcome.areas);
        setQuestion({ set, consent, areasChanged, ...outcome });
        setIsQuestionOpen(true);
        // Somebody else reviewed meanwhile: show what is approved now.
        if (areasChanged) void reload();
      } else if (outcome.kind === "failed") {
        // The button was disabled meanwhile, which takes the focus off it.
        window.requestAnimationFrame(() => {
          if (document.activeElement !== document.body) return;
          applyButtonRefs.current.get(set.id)?.focus();
        });
      }
    },
    [apply, reload],
  );

  return {
    askToApply,
    applyingSetId,
    applyError,
    setApplyButton,
    questions: {
      confirmSet,
      setConfirmSet,
      question,
      isQuestionOpen,
      setIsQuestionOpen,
      returnFocusToApply,
      runApply,
    },
  };
};

/** The questions before anything is saved, one after the other. */
export const ApplySuggestionsQuestions: React.FC<{
  questions: ReturnType<typeof useApplySuggestions>["questions"];
  /** False on a plan without version history: the old file is deleted. */
  keepsPreviousVersion: boolean;
}> = ({ questions, keepsPreviousVersion }) => {
  const {
    confirmSet,
    setConfirmSet,
    question,
    isQuestionOpen,
    setIsQuestionOpen,
    returnFocusToApply,
    runApply,
  } = questions;
  return (
    <>
      <AlertDialog
        open={confirmSet !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmSet(null);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={returnFocusToApply}>
          <AlertDialogHeader>
            <AlertDialogTitle>Apply approved suggestions?</AlertDialogTitle>
            <AlertDialogDescription>
              {describeSuggestionsApply(keepsPreviousVersion)}
              {confirmSet && confirmSet.uncheckedPages.length > 0
                ? ` ${describeUncheckedCount(confirmSet.uncheckedPages.length)} and may still hold sensitive content.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const set = confirmSet;
                setConfirmSet(null);
                if (set) void runApply(set, {});
              }}
            >
              Apply and replace
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={isQuestionOpen} onOpenChange={setIsQuestionOpen}>
        <AlertDialogContent onCloseAutoFocus={returnFocusToApply}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {question?.kind === "pictures"
                ? "Remove whole pictures?"
                : "Review redaction result"}
            </AlertDialogTitle>
            <AlertDialogDescription className="max-h-[50dvh] overflow-y-auto break-words">
              {question?.areasChanged
                ? "The approved areas changed while you were asked. "
                : null}
              {question?.kind === "pictures"
                ? describePictureRemoval(question.pages)
                : (question?.message ??
                  "The engine may have removed more than the approved regions.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setIsQuestionOpen(false);
                if (!question) return;
                const { areas, consent } = question;
                void runApply(question.set, {
                  ...consent,
                  ...(question.kind === "pictures"
                    ? { picturesConfirmed: { areas, pages: question.pages } }
                    : {
                        warningsAccepted: {
                          areas,
                          warnings: question.warnings,
                        },
                      }),
                });
              }}
            >
              {question?.kind === "pictures"
                ? "Remove pictures and replace"
                : "Save anyway"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
