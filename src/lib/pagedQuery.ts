/**
 * Whole lists from PostgREST, which returns at most 1,000 rows per request
 * (`max_rows` in `supabase/config.toml`). A list either loads in full or
 * fails with `IncompleteListError`; nothing ever shows or zips part of one.
 */

/** Rows asked for per request; the API's own cap. */
export const DEFAULT_LIST_PAGE_SIZE = 1_000;

/** The most rows one list may hold (rooms are tested at 5,000 files). */
export const DEFAULT_LIST_MAX_ROWS = 20_000;

/**
 * The most rows of a room's folder or file list that a room page and a room
 * ZIP load (Sprint 3, task 16): well above the background ZIP's 20,000-file
 * ceiling, so a room past that ceiling still opens and a ZIP of it gets the
 * "too many files" answer instead of an incomplete list.
 */
export const ROOM_LIST_MAX_ROWS = 100_000;

export type IncompleteListReason = "page_error" | "aborted" | "too_many_rows";

const REASON_TEXT: Record<IncompleteListReason, string> = {
  page_error: "a page failed to load",
  aborted: "the load was aborted",
  too_many_rows: "the list has more rows than the limit",
};

/** A list that could not load in full. No rows travel with it. */
export class IncompleteListError extends Error {
  readonly reason: IncompleteListReason;

  constructor(reason: IncompleteListReason, options?: { cause?: unknown }) {
    super(`The list could not load in full: ${REASON_TEXT[reason]}.`, options);
    this.name = "IncompleteListError";
    this.reason = reason;
  }
}

type ListPage<T> = { data: T[] | null; error: unknown };

type FetchAllRowsOptions = {
  pageSize?: number;
  maxRows?: number;
  signal?: AbortSignal;
};

const assertPositiveInteger = (name: string, value: number): void => {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
};

/**
 * Loads every row of a list, a page at a time. Each page asks for
 * `[from, to]`; the next page starts after the rows actually received, so a
 * server cap below `pageSize` loses nothing. The list is complete only when a
 * page comes back empty, never on a short page. The query must be ordered by
 * a unique key (for tables, `id`) so pages neither overlap nor skip.
 *
 * Throws `IncompleteListError` on any page error, an abort or more than
 * `maxRows` rows.
 */
export const fetchAllRows = async <T>(
  fetchPage: (from: number, to: number) => PromiseLike<ListPage<T>>,
  options: FetchAllRowsOptions = {},
): Promise<T[]> => {
  const {
    pageSize = DEFAULT_LIST_PAGE_SIZE,
    maxRows = DEFAULT_LIST_MAX_ROWS,
    signal,
  } = options;
  assertPositiveInteger("pageSize", pageSize);
  assertPositiveInteger("maxRows", maxRows);

  const aborted = (): IncompleteListError =>
    new IncompleteListError("aborted", { cause: signal?.reason });

  const rows: T[] = [];
  while (true) {
    if (signal?.aborted) throw aborted();

    let page: ListPage<T>;
    try {
      page = await fetchPage(rows.length, rows.length + pageSize - 1);
    } catch (error) {
      if (signal?.aborted) throw aborted();
      throw new IncompleteListError("page_error", { cause: error });
    }
    // Supabase answers an aborted request with an error response, so the
    // abort is checked before the page's own error.
    if (signal?.aborted) throw aborted();
    if (page.error) {
      throw new IncompleteListError("page_error", { cause: page.error });
    }
    if (!Array.isArray(page.data)) {
      throw new IncompleteListError("page_error", {
        cause: new TypeError("The page has no rows array."),
      });
    }

    if (page.data.length === 0) return rows;
    if (rows.length + page.data.length > maxRows) {
      throw new IncompleteListError("too_many_rows");
    }
    rows.push(...page.data);
  }
};

/** The code every route answers an incomplete list with. */
export const LIST_INCOMPLETE_CODE = "LIST_INCOMPLETE" as const;

type IncompleteListFailure = {
  status: 500 | 503;
  body: { error: string; code: typeof LIST_INCOMPLETE_CODE };
};

/**
 * The error answer for a list that could not load in full, or null when the
 * error is something else. A failed page or an abort may pass on a retry
 * (503); a list over the row limit will not (500).
 */
export const incompleteListFailure = (
  error: unknown,
  message: string,
): IncompleteListFailure | null => {
  if (!(error instanceof IncompleteListError)) return null;
  return {
    status: error.reason === "too_many_rows" ? 500 : 503,
    body: { error: message, code: LIST_INCOMPLETE_CODE },
  };
};

type WholeListsResult<T> =
  | { ok: true; lists: T }
  | {
      ok: false;
      failure: IncompleteListFailure;
      /** For the server log; never sent to the client. */
      error: IncompleteListError;
    };

/**
 * Settles a load of whole lists for a route: the lists, or the error answer
 * that replaces them. Other errors are rethrown.
 */
export const loadWholeLists = async <T>(
  load: PromiseLike<T>,
  message: string,
): Promise<WholeListsResult<T>> => {
  try {
    return { ok: true, lists: await load };
  } catch (error) {
    const failure = incompleteListFailure(error, message);
    if (!failure || !(error instanceof IncompleteListError)) throw error;
    return { ok: false, failure, error };
  }
};
