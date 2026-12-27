"use client";

import type { ExtensionRedactionReviewDialogProps } from "@dockosha/extension-api";
import React from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * The redaction review as a dialog on the document's own page. The app lends
 * it to an add-on through the slot `document.redaction-actions`. It takes the
 * document from `useInternalDocumentViewer`, so it works only there.
 */
export const RedactionReviewDialog: React.FC<
  ExtensionRedactionReviewDialogProps
> = ({ open, onOpenChange, title, icon: Icon, introduction, view }) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="max-w-5xl">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          {Icon ? <Icon className="size-5 shrink-0" /> : null}
          {title}
        </DialogTitle>
        {introduction ? (
          <DialogDescription asChild>
            <div>{introduction}</div>
          </DialogDescription>
        ) : null}
      </DialogHeader>
      {view.kind === "review" ? view.notes : view.content}
    </DialogContent>
  </Dialog>
);
