"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Trash as Trash2,
  Warning as AlertTriangle,
} from "@phosphor-icons/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useWorkspaceRole } from "@/hooks/useWorkspaceRole";
import { createSupabaseBrowserClient } from "@/lib/supabase/browserClient";
import { showError, showSuccess } from "@/lib/toast";
import { useGlobalStore } from "@/providers/globalStoreProvider";

/**
 * Deleting the workspace or the account. Part of the Profile tab, and shown on
 * its own when the workspace has no active plan (`DANGER_ZONE_PATH`), so it
 * reads nothing that needs one.
 */
export const DangerZone: React.FC = () => {
  const router = useRouter();
  const supabase = useMemo(() => createSupabaseBrowserClient(), []);
  const authUser = useGlobalStore((s) => s.authUser);
  const setAuthUser = useGlobalStore((s) => s.setAuthUser);
  const setIsAuthenticated = useGlobalStore((s) => s.setIsAuthenticated);
  const setUserProfile = useGlobalStore((s) => s.setUserProfile);
  const workspaces = useGlobalStore((s) => s.workspaces);
  const setWorkspaces = useGlobalStore((s) => s.setWorkspaces);
  const currentWorkspaceId = useGlobalStore((s) => s.currentWorkspaceId);
  const setCurrentWorkspaceId = useGlobalStore((s) => s.setCurrentWorkspaceId);
  const setCurrentWorkspaceSubscription = useGlobalStore(
    (s) => s.setCurrentWorkspaceSubscription,
  );
  const setIsUserOnboarded = useGlobalStore((s) => s.setIsUserOnboarded);
  const { role: workspaceRole } = useWorkspaceRole(currentWorkspaceId);

  // The name to type, when the store does not have it.
  const [loadedName, setLoadedName] = useState("");

  // Account deletion state
  const [isDeleteAccountDialogOpen, setDeleteAccountDialogOpen] =
    useState(false);
  const [deleteAccountConfirmation, setDeleteAccountConfirmation] =
    useState("");
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);

  // Workspace deletion state (owner only)
  const [isDeleteWorkspaceDialogOpen, setDeleteWorkspaceDialogOpen] =
    useState(false);
  const [deleteWorkspaceConfirmation, setDeleteWorkspaceConfirmation] =
    useState("");
  const [isDeletingWorkspace, setIsDeletingWorkspace] = useState(false);

  const accountDeleteExpectedValue = useMemo(() => {
    const email = authUser?.email?.trim();
    if (email) return email.toLowerCase();
    return "delete";
  }, [authUser?.email]);

  const accountDeletePromptValue = authUser?.email?.trim() || "DELETE";

  const accountDeleteConfirmationMatches = useMemo(() => {
    if (!deleteAccountConfirmation) return false;
    return (
      deleteAccountConfirmation.trim().toLowerCase() ===
      accountDeleteExpectedValue
    );
  }, [accountDeleteExpectedValue, deleteAccountConfirmation]);

  const handleDeleteAccountDialogOpenChange = useCallback((open: boolean) => {
    setDeleteAccountDialogOpen(open);
    if (!open) {
      setDeleteAccountConfirmation("");
    }
  }, []);

  const storedWorkspaceName =
    workspaces.find((ws) => ws.id === currentWorkspaceId)?.name?.trim() ?? "";
  const workspaceDeletePromptValue = storedWorkspaceName || loadedName;

  useEffect(() => {
    if (!currentWorkspaceId || storedWorkspaceName) return;
    let active = true;
    void supabase
      .from("workspaces")
      .select("name")
      .eq("id", currentWorkspaceId)
      .maybeSingle()
      .then(({ data }) => {
        if (active) setLoadedName(data?.name?.trim() ?? "");
      });
    return () => {
      active = false;
    };
  }, [currentWorkspaceId, storedWorkspaceName, supabase]);

  const workspaceDeleteConfirmationMatches = useMemo(() => {
    if (!deleteWorkspaceConfirmation || !workspaceDeletePromptValue) {
      return false;
    }
    // Server compares case-insensitively after trimming (workspace-delete route).
    return (
      deleteWorkspaceConfirmation.trim().toLowerCase() ===
      workspaceDeletePromptValue.toLowerCase()
    );
  }, [deleteWorkspaceConfirmation, workspaceDeletePromptValue]);

  const handleDeleteWorkspaceDialogOpenChange = useCallback((open: boolean) => {
    setDeleteWorkspaceDialogOpen(open);
    if (!open) {
      setDeleteWorkspaceConfirmation("");
    }
  }, []);

  const handleDeleteWorkspace = async () => {
    if (isDeletingWorkspace || !currentWorkspaceId) return;
    if (!workspaceDeleteConfirmationMatches) {
      showError("Please type the workspace name exactly to confirm deletion.");
      return;
    }

    setIsDeletingWorkspace(true);
    try {
      const res = await fetch("/api/settings/workspace-delete", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: currentWorkspaceId,
          confirmationName: deleteWorkspaceConfirmation.trim(),
        }),
      });
      const payload = (await res.json().catch(() => null)) as {
        error?: string;
        success?: boolean;
      } | null;

      if (!res.ok) {
        // The route returns curated error strings; safe to surface.
        throw new Error(payload?.error || "Failed to delete workspace");
      }

      const remaining = workspaces.filter((ws) => ws.id !== currentWorkspaceId);
      setWorkspaces(remaining);
      setCurrentWorkspaceId(remaining[0]?.id ?? null);
      setCurrentWorkspaceSubscription(null);

      showSuccess("Workspace deleted");
      handleDeleteWorkspaceDialogOpenChange(false);
      router.replace("/dashboard");
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to delete workspace";
      showError(message);
    } finally {
      setIsDeletingWorkspace(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (isDeletingAccount) return;
    if (!accountDeleteConfirmationMatches) {
      showError(
        authUser?.email
          ? "Please type your account email exactly to confirm deletion."
          : "Please type DELETE to confirm account deletion.",
      );
      return;
    }

    setIsDeletingAccount(true);
    try {
      const res = await fetch("/api/settings/account-delete", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmation: deleteAccountConfirmation.trim(),
        }),
      });
      const payload = (await res.json().catch(() => null)) as {
        error?: string;
        success?: boolean;
      } | null;

      if (!res.ok) {
        throw new Error(payload?.error || "Failed to delete account");
      }

      try {
        await supabase.auth.signOut();
      } catch (err) {
        console.warn("[account-delete] sign out failed; continuing", err);
      }

      setWorkspaces([]);
      setCurrentWorkspaceId(null);
      setCurrentWorkspaceSubscription(null);
      setIsUserOnboarded(false);
      setAuthUser(null);
      setIsAuthenticated(false);
      setUserProfile(null);

      showSuccess("Account deleted successfully");
      handleDeleteAccountDialogOpenChange(false);
      router.replace("/");
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to delete account";
      showError(message);
    } finally {
      setIsDeletingAccount(false);
    }
  };

  return (
    <Card className="overflow-hidden border-destructive/45 bg-destructive/[0.015] [box-shadow:none]">
      <CardHeader className="border-b border-destructive/20 pb-4">
        <div className="flex items-center gap-2">
          <AlertTriangle className="h-5 w-5 text-destructive" aria-hidden />
          <CardTitle className="text-destructive">Danger Zone</CardTitle>
        </div>
        <CardDescription>
          Irreversible actions that affect your workspace and account.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {workspaceRole === "owner" && currentWorkspaceId ? (
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <p className="text-sm font-medium">Delete this workspace</p>
              <p className="text-sm text-muted-foreground">
                Permanently deletes{" "}
                <span className="font-medium">
                  {workspaceDeletePromptValue || "this workspace"}
                </span>{" "}
                with all of its documents, data rooms, links, and analytics.
                Your account and other workspaces are not affected.
              </p>
            </div>
            <Dialog
              open={isDeleteWorkspaceDialogOpen}
              onOpenChange={handleDeleteWorkspaceDialogOpenChange}
            >
              <DialogTrigger asChild>
                <Button variant="destructive" size="sm" className="shrink-0">
                  <Trash2 className="mr-2 h-4 w-4" aria-hidden />
                  Delete Workspace
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle className="flex items-center gap-2 text-destructive">
                    <AlertTriangle className="h-5 w-5" aria-hidden />
                    Delete Workspace
                  </DialogTitle>
                  <DialogDescription asChild>
                    <div>
                      <p>
                        This action is permanent and cannot be undone. Deleting
                        this workspace will:
                      </p>
                      <ul className="mt-2 ml-4 list-disc space-y-1 text-sm text-muted-foreground">
                        <li>
                          Delete all documents, data rooms, and stored files
                        </li>
                        <li>
                          Disable all share links and delete their analytics
                        </li>
                        <li>Remove all workspace members and invites</li>
                      </ul>
                    </div>
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-2 pt-2">
                  <Label htmlFor="delete-workspace-confirmation">
                    Type{" "}
                    <span className="font-semibold">
                      {workspaceDeletePromptValue}
                    </span>{" "}
                    to confirm:
                  </Label>
                  <Input
                    id="delete-workspace-confirmation"
                    value={deleteWorkspaceConfirmation}
                    onChange={(e) =>
                      setDeleteWorkspaceConfirmation(e.target.value)
                    }
                    placeholder={workspaceDeletePromptValue}
                    disabled={isDeletingWorkspace}
                    autoComplete="off"
                  />
                </div>
                <DialogFooter className="gap-2">
                  <DialogClose asChild>
                    <Button variant="outline" disabled={isDeletingWorkspace}>
                      Cancel
                    </Button>
                  </DialogClose>
                  <Button
                    variant="destructive"
                    onClick={handleDeleteWorkspace}
                    disabled={
                      !workspaceDeleteConfirmationMatches || isDeletingWorkspace
                    }
                  >
                    {isDeletingWorkspace ? "Deleting..." : "Delete Workspace"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </div>
        ) : null}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <p className="text-sm font-medium">Delete this account</p>
            <p className="text-sm text-muted-foreground">
              This permanently deletes your authentication account and profile.
              Any workspaces you own (and all their data) will also be deleted.
              Workspaces you don’t own will remain.
            </p>
          </div>
          <Dialog
            open={isDeleteAccountDialogOpen}
            onOpenChange={handleDeleteAccountDialogOpenChange}
          >
            <DialogTrigger asChild>
              <Button variant="destructive" size="sm" className="shrink-0">
                <Trash2 className="mr-2 h-4 w-4" aria-hidden />
                Delete Account
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2 text-destructive">
                  <AlertTriangle className="h-5 w-5" aria-hidden />
                  Delete Account
                </DialogTitle>
                <DialogDescription asChild>
                  <div>
                    <p>
                      This action is permanent and cannot be undone. Deleting
                      your account will:
                    </p>
                    <ul className="mt-2 ml-4 list-disc space-y-1 text-sm text-muted-foreground">
                      <li>Delete your authentication account and profile</li>
                      <li>Remove your memberships and invites</li>
                      <li>Delete all workspaces you own and related files</li>
                    </ul>
                  </div>
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-2 pt-2">
                <Label htmlFor="delete-account-confirmation">
                  Type{" "}
                  <span className="font-semibold">
                    {accountDeletePromptValue}
                  </span>{" "}
                  to confirm:
                </Label>
                <Input
                  id="delete-account-confirmation"
                  value={deleteAccountConfirmation}
                  onChange={(e) => setDeleteAccountConfirmation(e.target.value)}
                  placeholder={accountDeletePromptValue}
                  disabled={isDeletingAccount}
                  autoComplete="off"
                />
              </div>
              <DialogFooter className="gap-2">
                <DialogClose asChild>
                  <Button variant="outline" disabled={isDeletingAccount}>
                    Cancel
                  </Button>
                </DialogClose>
                <Button
                  variant="destructive"
                  onClick={handleDeleteAccount}
                  disabled={
                    !accountDeleteConfirmationMatches || isDeletingAccount
                  }
                >
                  {isDeletingAccount ? "Deleting..." : "Delete Account"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      </CardContent>
    </Card>
  );
};

/** The Danger Zone on its own (`DANGER_ZONE_PATH`), without an active plan. */
export const DangerZoneSettings: React.FC = () => (
  <SettingsSection
    kicker="Workspace administration"
    title="Delete workspace or account"
    description="You can do this without an active plan."
  >
    <DangerZone />
    <Link
      href="/settings?tab=subscription"
      className={buttonVariants({ variant: "outline", size: "sm" })}
    >
      Back to Subscription &amp; Usage
    </Link>
  </SettingsSection>
);
