import { z } from "zod";

// Keyset pages for Core services that take an explicit caller (Pre-AI,
// items 9 and 10). Plan v1: `limit` defaults to 50 and is at most 200; the
// cursor is opaque. Lists are ordered by `(created_at, id)` unless a service
// says otherwise, and a page ends a list only when `nextCursor` is null.
//
// A cursor carries the position of the last item of a page (its raw database
// timestamp, so microseconds survive, and its id), the list it belongs to and
// the scope it was made for (a room or document id). A cursor from another
// list or scope, or one that was changed, is refused as invalid input.

export const SERVICE_PAGE_DEFAULT_LIMIT = 50;
export const SERVICE_PAGE_MAX_LIMIT = 200;

const CURSOR_MAX_LENGTH = 512;
const CURSOR_VERSION = 1;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What PostgREST returns for a timestamptz, for example
// 2026-12-22T10:00:00.123456+00:00.
const TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/;

/** `limit` and `cursor` of a page request, as the services accept them. */
export const servicePageRequestSchema = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(SERVICE_PAGE_MAX_LIMIT)
    .nullish()
    .transform((value) => value ?? SERVICE_PAGE_DEFAULT_LIMIT),
  cursor: z
    .string()
    .min(1)
    .max(CURSOR_MAX_LENGTH)
    .nullish()
    .transform((value) => value ?? null),
});

/** The keyset position after which the next page starts. */
export type ServicePagePosition = {
  /** The raw database timestamp of the last item. */
  at: string;
  id: string;
};

const cursorSchema = z
  .object({
    v: z.literal(CURSOR_VERSION),
    k: z.string().min(1).max(40),
    s: z.string().max(80),
    at: z.string().regex(TIMESTAMP_PATTERN),
    id: z.string().regex(UUID_PATTERN),
  })
  .strict();

/** Makes the opaque cursor for a list (`kind`) in a scope. */
export const encodeServiceCursor = (
  kind: string,
  scope: string,
  position: ServicePagePosition,
): string =>
  Buffer.from(
    JSON.stringify({
      v: CURSOR_VERSION,
      k: kind,
      s: scope,
      at: position.at,
      id: position.id.toLowerCase(),
    }),
    "utf8",
  ).toString("base64url");

/**
 * Reads a cursor made by `encodeServiceCursor` for the same list and scope.
 * Null when it is not one.
 */
export const decodeServiceCursor = (
  kind: string,
  scope: string,
  cursor: string,
): ServicePagePosition | null => {
  if (cursor.length > CURSOR_MAX_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    const parsed = cursorSchema.safeParse(decoded);
    if (!parsed.success) return null;
    if (parsed.data.k !== kind || parsed.data.s !== scope) return null;
    if (Number.isNaN(Date.parse(parsed.data.at.replace(" ", "T")))) {
      return null;
    }
    return { at: parsed.data.at, id: parsed.data.id };
  } catch {
    return null;
  }
};

/**
 * Splits the rows of a `limit + 1` query into a page and the cursor of the
 * next one (null when the extra row is absent, which ends the list).
 */
export const toServicePage = <Row, Item>(
  rows: readonly Row[],
  limit: number,
  options: {
    kind: string;
    scope: string;
    position: (row: Row) => ServicePagePosition;
    item: (row: Row) => Item;
  },
): { items: Item[]; nextCursor: string | null } => {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = pageRows.map((row) => options.item(row));
  const last = pageRows[pageRows.length - 1];
  return {
    items,
    nextCursor:
      hasMore && last !== undefined
        ? encodeServiceCursor(
            options.kind,
            options.scope,
            options.position(last),
          )
        : null,
  };
};

/** An ISO 8601 timestamp in UTC; the input unchanged when it is not a date. */
export const toIsoTimestamp = (value: string): string => {
  const time = Date.parse(value);
  return Number.isNaN(time) ? value : new Date(time).toISOString();
};
