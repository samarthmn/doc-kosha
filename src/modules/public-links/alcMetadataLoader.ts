import {
  DEFAULT_LIST_PAGE_SIZE,
  IncompleteListError,
  fetchAllRows,
} from "@/lib/pagedQuery";

type AlcMetadataPage<T> = {
  rows: readonly T[] | null;
  error: unknown | null;
};

type AlcMetadataPageRequest = {
  from: number;
  to: number;
  signal: AbortSignal;
};

type CollectPaginatedAlcMetadataArgs<T> = {
  signal: AbortSignal;
  fetchPage: (request: AlcMetadataPageRequest) => Promise<AlcMetadataPage<T>>;
  pageSize?: number;
};

type LoadCompleteAlcContentMetadataArgs<TFolder, TDocument> = {
  signal: AbortSignal;
  fetchFolderPage: (
    request: AlcMetadataPageRequest,
  ) => Promise<AlcMetadataPage<TFolder>>;
  fetchDocumentPage: (
    request: AlcMetadataPageRequest,
  ) => Promise<AlcMetadataPage<TDocument>>;
  pageSize?: number;
};

/**
 * Reads a complete, stably ordered metadata collection through
 * `fetchAllRows`: completion is proven by an empty page rather than a short
 * page because PostgREST may apply a server-side cap smaller than the
 * requested range.
 */
export const collectPaginatedAlcMetadata = async <T>({
  signal,
  fetchPage,
  pageSize = DEFAULT_LIST_PAGE_SIZE,
}: CollectPaginatedAlcMetadataArgs<T>): Promise<T[]> => {
  try {
    return await fetchAllRows<T>(
      async (from, to) => {
        const page = await fetchPage({ from, to, signal });
        return { data: page.rows ? [...page.rows] : null, error: page.error };
      },
      { pageSize, signal },
    );
  } catch (error) {
    // Supabase resolves an aborted PostgREST request with an error response.
    // Rethrow the signal's own abort so cancellation stays silent and cannot
    // become visible metadata failure UI.
    signal.throwIfAborted();
    // A failed page surfaces the page's own error to the dialog.
    if (error instanceof IncompleteListError && error.reason === "page_error") {
      throw error.cause;
    }
    throw error;
  }
};

/** Collects both metadata domains before exposing either one to the caller. */
export const loadCompleteAlcContentMetadata = async <TFolder, TDocument>({
  signal,
  fetchFolderPage,
  fetchDocumentPage,
  pageSize,
}: LoadCompleteAlcContentMetadataArgs<TFolder, TDocument>): Promise<{
  folders: TFolder[];
  documents: TDocument[];
}> => {
  signal.throwIfAborted();
  const pairedController = new AbortController();
  const abortPairedLoad = (): void => pairedController.abort();
  signal.addEventListener("abort", abortPairedLoad, { once: true });

  try {
    const [folders, documents] = await Promise.all([
      collectPaginatedAlcMetadata({
        signal: pairedController.signal,
        fetchPage: fetchFolderPage,
        pageSize,
      }),
      collectPaginatedAlcMetadata({
        signal: pairedController.signal,
        fetchPage: fetchDocumentPage,
        pageSize,
      }),
    ]);
    return { folders, documents };
  } catch (error) {
    // Promise.all rejects as soon as either crawler fails. Stop its sibling
    // before this paired operation becomes unreachable to the coordinator.
    pairedController.abort();
    throw error;
  } finally {
    signal.removeEventListener("abort", abortPairedLoad);
  }
};

type LatestAlcMetadataLoadArgs<T> = {
  load: (signal: AbortSignal) => Promise<T>;
  onStart: () => void;
  onSuccess: (value: T) => void;
  onError: (error: unknown) => void;
  onSettled: () => void;
};

type LatestAlcMetadataLoadCoordinator = {
  run: <T>(args: LatestAlcMetadataLoadArgs<T>) => Promise<void>;
  cancel: () => void;
};

/**
 * Owns one logical folder+document load at a time. Every callback that can
 * write React state is generation-gated, including the final loading clear.
 */
export const createLatestAlcMetadataLoadCoordinator =
  (): LatestAlcMetadataLoadCoordinator => {
    let generation = 0;
    let activeController: AbortController | null = null;

    const cancel = (): void => {
      generation += 1;
      activeController?.abort();
      activeController = null;
    };

    const run = async <T>({
      load,
      onStart,
      onSuccess,
      onError,
      onSettled,
    }: LatestAlcMetadataLoadArgs<T>): Promise<void> => {
      const previousController = activeController;
      const requestGeneration = generation + 1;
      generation = requestGeneration;
      previousController?.abort();

      const controller = new AbortController();
      activeController = controller;
      const isCurrent = (): boolean =>
        generation === requestGeneration &&
        activeController === controller &&
        !controller.signal.aborted;

      onStart();
      try {
        const value = await load(controller.signal);
        if (!isCurrent()) return;
        onSuccess(value);
      } catch (error) {
        if (!isCurrent()) return;
        onError(error);
      } finally {
        if (isCurrent()) {
          activeController = null;
          onSettled();
        }
      }
    };

    return { run, cancel };
  };
