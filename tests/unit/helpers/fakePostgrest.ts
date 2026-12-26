// A small in-memory PostgREST for unit tests: the Supabase client talks to it
// through `globalThis.fetch`. It answers at most 1,000 rows per request, as
// the real API does (`max_rows` in `supabase/config.toml`).

export type FakeRow = Record<string, unknown>;
export type FakeTables = Record<string, FakeRow[]>;

const MAX_ROWS = 1_000;
const NOT_FILTERS = new Set([
  "select",
  "order",
  "limit",
  "offset",
  "columns",
  "on_conflict",
]);

const likePattern = (value: string): RegExp =>
  new RegExp(
    `^${value.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[%*]/g, "[\\s\\S]*")}$`,
    "i",
  );

const matches = (row: FakeRow, column: string, condition: string): boolean => {
  const dot = condition.indexOf(".");
  const operator = condition.slice(0, dot);
  const operand = condition.slice(dot + 1);
  const value = row[column] ?? null;
  switch (operator) {
    case "eq":
      return value !== null && String(value) === operand;
    case "neq":
      return value !== null && String(value) !== operand;
    case "is":
      return operand === "null" && value === null;
    case "lt":
      return value !== null && String(value) < operand;
    case "ilike":
      return typeof value === "string" && likePattern(operand).test(value);
    default:
      throw new Error(`fakePostgrest: unsupported filter ${condition}`);
  }
};

/** The row as the API returns it: a plain column list leaves out the rest. */
const project = (row: FakeRow, select: string | null): FakeRow =>
  select && /^\w+(,\w+)*$/.test(select)
    ? Object.fromEntries(
        select.split(",").map((column) => [column, row[column] ?? null]),
      )
    : row;

type FakeRequest = { method: string; table: string };

/** Installs the fake and returns the requests it served, in order. */
export const installFakePostgrest = (
  tables: FakeTables,
): { requests: FakeRequest[]; restore: () => void } => {
  const previousFetch = globalThis.fetch;
  const requests: FakeRequest[] = [];
  let nextId = 1;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const table = url.pathname.replace("/rest/v1/", "");
    const rows = (tables[table] ??= []);
    requests.push({ method: request.method, table });

    const selected = () =>
      rows.filter((row) =>
        [...url.searchParams].every(
          ([column, condition]) =>
            NOT_FILTERS.has(column) || matches(row, column, condition),
        ),
      );
    let result: FakeRow[];
    if (request.method === "GET") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? MAX_ROWS);
      const found = selected();
      if (url.searchParams.get("order")?.startsWith("id.asc")) {
        found.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      }
      result = found
        .slice(offset, offset + Math.min(limit, MAX_ROWS))
        .map((row) => project(row, url.searchParams.get("select")));
    } else if (request.method === "POST") {
      const body = (await request.json()) as FakeRow | FakeRow[];
      result = (Array.isArray(body) ? body : [body]).map((row) => ({
        id: `new-${nextId++}`,
        replaced_at: new Date().toISOString(),
        ...row,
      }));
      rows.push(...result);
    } else if (request.method === "PATCH") {
      const patch = (await request.json()) as FakeRow;
      result = selected();
      for (const row of result) Object.assign(row, patch);
    } else if (request.method === "DELETE") {
      result = selected();
      tables[table] = rows.filter((row) => !result.includes(row));
    } else {
      throw new Error(`fakePostgrest: unsupported method ${request.method}`);
    }

    const wantsObject = request.headers
      .get("accept")
      ?.includes("vnd.pgrst.object");
    if (wantsObject && result.length !== 1) {
      return Response.json(
        { code: "PGRST116", message: "not one row", details: "0 rows" },
        { status: 406 },
      );
    }
    return Response.json(wantsObject ? result[0] : result);
  };

  return {
    requests,
    restore: () => {
      globalThis.fetch = previousFetch;
    },
  };
};
