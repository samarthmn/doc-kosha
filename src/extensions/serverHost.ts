import "server-only";

import {
  EXTENSION_API_VERSION,
  type ExtensionBackgroundHost,
  type ExtensionEmailContent,
  type ExtensionLogger,
  type ExtensionRequestHost,
  type ExtensionTextHelpers,
  type ExtensionViewerLanguage,
} from "@dockosha/extension-api";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  auditActionLabel,
  auditResourceKindLabel,
  auditResourceLabel,
} from "@/lib/auditActions";
import { auditActorLabel, auditActorTypeLabel } from "@/lib/auditActors";
import { toCsv } from "@/lib/csv";
import { createSupabaseServerClient } from "@/lib/supabase/serverClient";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { isPaidFeature } from "@/modules/billing/features";
import { sendAppEmail } from "@/server/emailHelper";
import { processLogger } from "@/server/processLogger";
import { hasWorkspaceFeature } from "@/server/workspaceFeature";
import {
  buildExtensionAuditLabels,
  extensionAuditActionLabel,
  extensionAuditResourceKindLabel,
} from "./auditLabels";
import { createExtensionHostServices } from "./hostServices";
import { getServerExtensionRegistry } from "./registry";

/**
 * What the app lends the add-on. The add-on gets the same database clients
 * the app's own routes use, and nothing that would let it skip a check the
 * app relies on: the user client keeps row-level security, and paid
 * features are answered by the app, failing closed. The members since
 * version 2 (Core services, jobs, rate limits, audit, billing, document
 * versions) come from `hostServices.ts`, where each one fails closed.
 */

const EmailAddressSchema = z.string().trim().email();
const EmailContentSchema = z.object({
  subject: z.string().trim().min(1).max(998),
  html: z.string().min(1),
  text: z.string().min(1),
});

const extensionLogger = (addonId: string): ExtensionLogger => ({
  info: (message, context) =>
    processLogger.info(`[extension:${addonId}] ${message}`, context),
  warn: (message, context) =>
    processLogger.warn(`[extension:${addonId}] ${message}`, context),
  error: (message, context) =>
    processLogger.error(`[extension:${addonId}] ${message}`, context),
});

/** The add-on's viewer text in one language; empty without an add-on. */
export const extensionViewerMessagesFor = (
  language: ExtensionViewerLanguage,
): Readonly<Record<string, string>> =>
  getServerExtensionRegistry()?.manifest.viewerMessages?.[language] ?? {};

/** Renders an add-on email by id; null when there is no such email. */
export const renderExtensionEmailById = async (
  emailId: string,
  data: unknown,
): Promise<ExtensionEmailContent | null> => {
  const emails = getServerExtensionRegistry()?.manifest.emails;
  if (!emails || !Object.prototype.hasOwnProperty.call(emails, emailId)) {
    return null;
  }
  const content = await emails[emailId].render(data);
  return EmailContentSchema.parse(content);
};

const extensionAuditLabels = () =>
  buildExtensionAuditLabels(
    getServerExtensionRegistry()?.manifest.auditActions,
  );

// The same functions the audit screen and the app's CSV exports use, so an
// add-on's output carries the app's text and the app's CSV safety. The add-on's
// own entries carry the names from its manifest.
const extensionTextHelpers: ExtensionTextHelpers = {
  audit: {
    actionLabel: (action) =>
      extensionAuditActionLabel(extensionAuditLabels(), action) ??
      auditActionLabel(action),
    resourceKindLabel: (kind) =>
      extensionAuditResourceKindLabel(extensionAuditLabels(), kind) ??
      auditResourceKindLabel(kind),
    resourceLabel: auditResourceLabel,
    actorLabel: auditActorLabel,
    actorTypeLabel: auditActorTypeLabel,
  },
  csvRow: (cells) => toCsv([[...cells]]),
};

// The generated Database type is the app's; the add-on sees an untyped client.
const asUntypedClient = (client: unknown): SupabaseClient =>
  client as SupabaseClient;

export const createExtensionBackgroundHost = (
  addonId: string,
): ExtensionBackgroundHost => ({
  apiVersion: EXTENSION_API_VERSION,
  log: extensionLogger(addonId),
  text: extensionTextHelpers,
  createServiceDatabaseClient: () =>
    asUntypedClient(createSupabaseServiceClient()),
  // The app's own paid-feature decision. Fails closed: an unknown feature, a
  // malformed workspace id or any error answers false.
  hasWorkspaceFeature: async (workspaceId, feature) =>
    isPaidFeature(feature) && hasWorkspaceFeature(workspaceId, feature),
  sendEmail: async ({ to, emailId, data }) => {
    const address = EmailAddressSchema.parse(to);
    const content = await renderExtensionEmailById(emailId, data);
    if (!content) throw new Error(`The add-on has no email "${emailId}"`);
    await sendAppEmail({
      to: address,
      subject: content.subject,
      html: content.html,
      text: content.text,
    });
  },
  getViewerMessages: extensionViewerMessagesFor,
  ...createExtensionHostServices(addonId),
});

export const createExtensionRequestHost = (
  addonId: string,
): ExtensionRequestHost => {
  const background = createExtensionBackgroundHost(addonId);
  const getSignedInUser: ExtensionRequestHost["getSignedInUser"] = async () => {
    const supabase = await createSupabaseServerClient();
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) return null;
    return { id: data.user.id, email: data.user.email ?? null };
  };
  return {
    ...background,
    getSignedInUser,
    createUserDatabaseClient: async () =>
      asUntypedClient(await createSupabaseServerClient()),
    isSignedInWorkspaceOwner: async (workspaceId) => {
      if (!z.string().uuid().safeParse(workspaceId).success) return false;
      const supabase = await createSupabaseServerClient();
      const { data: userData, error: userError } =
        await supabase.auth.getUser();
      if (userError || !userData.user) return false;
      const { data, error } = await supabase.rpc("has_workspace_role", {
        ws: workspaceId,
        roles: ["owner"],
      });
      return !error && data === true;
    },
  };
};
