"use client";

import React from "react";
import { ShieldCheck } from "@phosphor-icons/react";
import InternalAuditLogSection from "@/components/analytics/InternalAuditLogSection";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useWorkspaceRole } from "@/hooks/useWorkspaceRole";
import { useGlobalStore } from "@/providers/globalStoreProvider";

/**
 * The owner's log of the whole workspace: every room and document, and what
 * belongs to neither, such as library folders and connections. The database
 * gives anybody else no rows.
 */
const WorkspaceAuditLogSettings: React.FC = () => {
  const workspaceId = useGlobalStore((s) => s.currentWorkspaceId);
  const { role, isLoading } = useWorkspaceRole(workspaceId);

  if (isLoading) {
    return (
      <div role="status" className="space-y-3">
        <span className="sr-only">Loading the audit log…</span>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }

  if (!workspaceId || role !== "owner") {
    return (
      <EmptyState
        title="Access restricted"
        description="Only the workspace owner can see the audit log."
        icon={
          <ShieldCheck className="h-6 w-6 text-muted-foreground" aria-hidden />
        }
        compact
        className="py-10"
      />
    );
  }

  return <InternalAuditLogSection workspaceId={workspaceId} wholeWorkspace />;
};

export default WorkspaceAuditLogSettings;
