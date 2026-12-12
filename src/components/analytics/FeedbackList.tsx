"use client";

import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  ChatCenteredText,
  DownloadSimple,
  WarningCircle,
} from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { SurfaceCard } from "@/components/ui/surface-card";
import { useWorkspaceRole } from "@/hooks/useWorkspaceRole";
import { showError, showSuccess } from "@/lib/toast";
import { cn } from "@/lib/utils";
import type {
  FeedbackListItem,
  FeedbackListPage,
} from "@/modules/feedback/types";

type FeedbackResourceType = "document" | "data_room";

const receivedFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

const formatReceived = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : receivedFormat.format(date);
};

export type FeedbackListViewProps = {
  status: "loading" | "error" | "ready";
  items: FeedbackListItem[];
  /** The workspace owner exports; everyone else only reads. */
  canExport: boolean;
  exporting?: boolean;
  onExport?: () => void;
  onRetry: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  loadMoreFailed?: boolean;
  onLoadMore?: () => void;
  className?: string;
};

const FeedbackCard: React.FC<{ item: FeedbackListItem }> = ({ item }) => (
  <li className="min-w-0 rounded-lg border border-border/70 bg-card/40 p-4">
    <p className="text-sm break-words whitespace-pre-wrap">{item.message}</p>
    <dl className="mt-3 grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
      <dt className="text-muted-foreground">From</dt>
      <dd className="min-w-0 break-words">
        {item.senderEmail ?? (
          <span className="text-muted-foreground">Email not collected</span>
        )}
      </dd>
      <dt className="text-muted-foreground">Link</dt>
      <dd className="min-w-0 break-words">{item.linkName}</dd>
      {item.fileName ? (
        <>
          <dt className="text-muted-foreground">File</dt>
          <dd className="min-w-0 break-words">{item.fileName}</dd>
        </>
      ) : null}
      <dt className="text-muted-foreground">Received</dt>
      <dd>
        <time dateTime={item.createdAt}>{formatReceived(item.createdAt)}</time>
      </dd>
    </dl>
  </li>
);

/** The feedback section of document and room analytics, without data loading. */
export const FeedbackListView: React.FC<FeedbackListViewProps> = ({
  status,
  items,
  canExport,
  exporting = false,
  onExport,
  onRetry,
  hasMore = false,
  loadingMore = false,
  loadMoreFailed = false,
  onLoadMore,
  className,
}) => {
  const titleId = useId();

  return (
    <section
      id="feedback"
      aria-labelledby={titleId}
      className={cn("scroll-mt-24", className)}
    >
      <SurfaceCard className="bg-card/35 [box-shadow:none]">
        <CardHeader className="flex flex-col gap-3 border-b border-border/60 pb-4 sm:flex-row sm:items-start sm:justify-between">
          <CardTitle id={titleId} className="text-lg font-medium">
            Feedback
          </CardTitle>
          {canExport && status === "ready" && items.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="self-start"
              onClick={onExport}
              disabled={exporting}
              aria-busy={exporting || undefined}
            >
              <DownloadSimple className="h-4 w-4" aria-hidden />
              Export CSV
            </Button>
          ) : null}
        </CardHeader>
        <CardContent className="pt-4">
          {status === "loading" ? (
            <div aria-busy="true" className="space-y-3">
              <span role="status" className="sr-only">
                Loading feedback
              </span>
              {Array.from({ length: 3 }).map((_, index) => (
                <Skeleton
                  key={`feedback_skeleton_${index}`}
                  className="h-24 w-full rounded-lg motion-reduce:animate-none"
                />
              ))}
            </div>
          ) : status === "error" ? (
            <div
              role="alert"
              className="flex flex-col items-center gap-3 py-8 text-center"
            >
              <WarningCircle className="h-6 w-6 text-destructive" aria-hidden />
              <p className="text-sm">Feedback couldn&apos;t load.</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRetry}
              >
                Try again
              </Button>
            </div>
          ) : items.length === 0 ? (
            <div className="flex flex-col items-center gap-3 py-8 text-center">
              <ChatCenteredText
                className="h-6 w-6 text-muted-foreground"
                aria-hidden
              />
              <p className="text-sm text-muted-foreground">No feedback yet.</p>
            </div>
          ) : (
            <div className="space-y-4">
              <ul className="space-y-3" aria-labelledby={titleId}>
                {items.map((item) => (
                  <FeedbackCard key={item.id} item={item} />
                ))}
              </ul>
              {loadMoreFailed ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-center gap-3 text-sm"
                >
                  <span>More feedback couldn&apos;t load.</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onLoadMore}
                  >
                    Try again
                  </Button>
                </div>
              ) : hasMore ? (
                <div className="flex justify-center">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onLoadMore}
                    disabled={loadingMore}
                    aria-busy={loadingMore || undefined}
                  >
                    {loadingMore ? "Loading…" : "Load more"}
                  </Button>
                </div>
              ) : null}
            </div>
          )}
        </CardContent>
      </SurfaceCard>
    </section>
  );
};

const isFeedbackPage = (value: unknown): value is FeedbackListPage =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as FeedbackListPage).items) &&
  ((value as FeedbackListPage).nextCursor === null ||
    typeof (value as FeedbackListPage).nextCursor === "string");

const filenameFromDisposition = (header: string | null): string | null => {
  const match = header?.match(/filename="([^"]+)"/i);
  const name = match?.[1]?.split(/[/\\]/).pop()?.trim();
  return name ? name : null;
};

export type FeedbackListProps = {
  resourceType: FeedbackResourceType;
  resourceId: string;
  workspaceId: string;
  className?: string;
};

/** Loads and shows a document's or room's feedback; the owner can export it. */
const FeedbackList: React.FC<FeedbackListProps> = ({
  resourceType,
  resourceId,
  workspaceId,
  className,
}) => {
  const { role } = useWorkspaceRole(workspaceId);
  const [status, setStatus] =
    useState<FeedbackListViewProps["status"]>("loading");
  const [items, setItems] = useState<FeedbackListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [exporting, setExporting] = useState(false);
  const requestRef = useRef<AbortController | null>(null);

  const fetchPage = useCallback(
    async (cursor: string | null, signal: AbortSignal) => {
      const params = new URLSearchParams({ resourceType, resourceId });
      if (cursor) params.set("cursor", cursor);
      const res = await fetch(`/api/analytics/feedback?${params}`, {
        credentials: "include",
        cache: "no-store",
        signal,
      });
      if (!res.ok) throw new Error(`Feedback request failed: ${res.status}`);
      const body: unknown = await res.json();
      if (!isFeedbackPage(body)) throw new Error("Unexpected feedback page");
      return body;
    },
    [resourceId, resourceType],
  );

  const loadFirstPage = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setStatus("loading");
    setLoadingMore(false);
    setLoadMoreFailed(false);
    try {
      const page = await fetchPage(null, controller.signal);
      if (controller.signal.aborted) return;
      setItems(page.items);
      setNextCursor(page.nextCursor);
      setStatus("ready");
    } catch (error) {
      if (controller.signal.aborted) return;
      console.error("[FeedbackList] load failed", error);
      setStatus("error");
    }
  }, [fetchPage]);

  useEffect(() => {
    void loadFirstPage();
    return () => requestRef.current?.abort();
  }, [loadFirstPage]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setLoadingMore(true);
    setLoadMoreFailed(false);
    try {
      const page = await fetchPage(nextCursor, controller.signal);
      if (controller.signal.aborted) return;
      setItems((current) => {
        const seen = new Set(current.map((item) => item.id));
        return [...current, ...page.items.filter((item) => !seen.has(item.id))];
      });
      setNextCursor(page.nextCursor);
    } catch (error) {
      if (controller.signal.aborted) return;
      console.error("[FeedbackList] load more failed", error);
      setLoadMoreFailed(true);
    } finally {
      if (!controller.signal.aborted) setLoadingMore(false);
    }
  }, [fetchPage, loadingMore, nextCursor]);

  const exportCsv = useCallback(async () => {
    setExporting(true);
    try {
      const params = new URLSearchParams({ resourceType, resourceId });
      const res = await fetch(`/api/analytics/export/feedback?${params}`, {
        credentials: "include",
        cache: "no-store",
      });
      if (!res.ok) {
        showError(
          res.status === 413
            ? "Too much feedback to export at once."
            : "Export failed. Please try again.",
        );
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download =
        filenameFromDisposition(res.headers.get("Content-Disposition")) ??
        "feedback.csv";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Let the browser begin the download before revoking.
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showSuccess("Export complete");
    } catch (error) {
      console.error("[FeedbackList] export failed", error);
      showError("Export failed. Please try again.");
    } finally {
      setExporting(false);
    }
  }, [resourceId, resourceType]);

  return (
    <FeedbackListView
      status={status}
      items={items}
      canExport={role === "owner"}
      exporting={exporting}
      onExport={() => void exportCsv()}
      onRetry={() => void loadFirstPage()}
      hasMore={Boolean(nextCursor)}
      loadingMore={loadingMore}
      loadMoreFailed={loadMoreFailed}
      onLoadMore={() => void loadMore()}
      className={className}
    />
  );
};

export default FeedbackList;
