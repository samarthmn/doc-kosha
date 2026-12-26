import "server-only";

import type {
  ExtensionAnalyticsAnswer,
  ExtensionAnalyticsVisitsData,
  ExtensionAnalyticsVisitsInput,
  ExtensionFolder,
  ExtensionListScopeInput,
  ExtensionOrganizeDocumentInput,
  ExtensionPageTextAnswer,
  ExtensionPageTextInput,
  ExtensionPhraseQuery,
  ExtensionPhrasesAnswer,
  ExtensionRedactionSuggestion,
  ExtensionRedactionSuggestionInput,
  ExtensionRedactionSuggestionSource,
  ExtensionResolvedScope,
  ExtensionScopeDocument,
  ExtensionWorkspaceBilling,
  ServiceCaller,
  ServicePage,
  ServiceResult,
} from "@dockosha/extension-api";

/**
 * TEMPORARY. The Core functions behind extension API version 3 that are
 * written at the same time as the API. Each one throws, so the host answers
 * `500 SERVER_ERROR` and nothing is read or written.
 *
 * `hostServices.ts` calls them by these names. When a module has its
 * function, `hostServices.ts` calls the module and the entry here goes; when
 * the last one is gone, so is this file.
 */

const notAvailable = (name: string): Error =>
  new Error(`${name} is not available yet`);

/** `src/modules/documents/server/scopeList.ts` */
export const listScopeDocuments = async (
  _caller: ServiceCaller,
  _input: ExtensionListScopeInput,
): Promise<
  ServiceResult<{
    scope: ExtensionResolvedScope;
    page: ServicePage<ExtensionScopeDocument>;
  }>
> => {
  throw notAvailable("listScopeDocuments");
};

/** `src/modules/documents/server/derivedContent.ts` */
export const getPageTextCached = async (
  _caller: ServiceCaller,
  _documentId: string,
  _options: Omit<ExtensionPageTextInput, "documentId">,
): Promise<ServiceResult<{ text: ExtensionPageTextAnswer }>> => {
  throw notAvailable("getPageTextCached");
};

/** `src/modules/documents/server/pageText.ts` */
export const findPhrases = async (
  _caller: ServiceCaller,
  _documentId: string,
  _options: { versionRef: string; phrases: readonly ExtensionPhraseQuery[] },
): Promise<ServiceResult<{ found: ExtensionPhrasesAnswer }>> => {
  throw notAvailable("findPhrases");
};

/** `src/modules/documents/server/organize.ts` */
export const organizeDocument = async (
  _caller: ServiceCaller,
  _input: ExtensionOrganizeDocumentInput,
): Promise<
  ServiceResult<{
    /** The full document is read back through the document service. */
    document: { id: string };
    changed: boolean;
    createdFolders: readonly ExtensionFolder[];
  }>
> => {
  throw notAvailable("organizeDocument");
};

/** `src/modules/documents/server/redactionSuggestions.ts` */
export const submitRedactionSuggestions = async (
  _caller: ServiceCaller,
  _input: {
    documentId: string;
    versionRef: string;
    source: ExtensionRedactionSuggestionSource;
    suggestions: readonly ExtensionRedactionSuggestionInput[];
    uncheckedPages?: readonly number[];
    requestKey?: string;
  },
): Promise<
  ServiceResult<{
    setId: string;
    versionRef: string;
    suggestions: readonly ExtensionRedactionSuggestion[];
  }>
> => {
  throw notAvailable("submitRedactionSuggestions");
};

/** `src/modules/advanced-analytics/server/visits.ts` */
export const readAnalyticsVisits = async (
  _caller: ServiceCaller,
  _input: ExtensionAnalyticsVisitsInput,
): Promise<
  ServiceResult<{
    analytics: ExtensionAnalyticsAnswer<ExtensionAnalyticsVisitsData>;
  }>
> => {
  throw notAvailable("readAnalyticsVisits");
};

/** `src/modules/billing/server/workspaceBillingStatus.ts` */
export const readWorkspaceBillingStatus = async (
  _workspaceId: string,
): Promise<ExtensionWorkspaceBilling | null> => {
  throw notAvailable("readWorkspaceBillingStatus");
};
