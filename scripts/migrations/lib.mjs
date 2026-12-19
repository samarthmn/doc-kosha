// Shared code for `pnpm migrations:pending` and `pnpm migrations:check`.
//
// Two migration streams are applied in release order:
//
//   1. Core: supabase/migrations/ in this repository. Supabase applies these
//      and records them in its own history table,
//      supabase_migrations.schema_migrations (version, name, statements).
//   2. Add-on (optional): <dir>/supabase/migrations/ in an add-on checkout.
//      The add-on's own runner applies these after Core and records them in
//      premium_migrations.schema_migrations (version, name, checksum, ...).
//      Each add-on migration names the Core migration it needs on its first
//      line: `-- requires-core: <version>`.
//
// Both commands only read: every query runs inside
// `begin transaction read only`, which is rolled back at the end.
//
// The database client below speaks the Postgres wire protocol with Node
// built-ins only (simple query protocol, text results), so these commands
// need no extra package, no psql and no Docker.

import { Buffer } from "node:buffer";
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import tls from "node:tls";
import { URL, fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const CORE_MIGRATIONS_DIR = path.join(REPO_ROOT, "supabase", "migrations");
const SUPABASE_CONFIG = path.join(REPO_ROOT, "supabase", "config.toml");
const DEFAULT_DB_PORT = 54322;

const CORE_HISTORY = "supabase_migrations.schema_migrations";
const ADDON_HISTORY = "premium_migrations.schema_migrations";

// Supabase's own file name rule: digits, an underscore, a name, ".sql".
const MIGRATION_FILE = /^(\d+)_(.*)\.sql$/;
const REQUIRES_CORE = /^--\s*requires-core:\s*(\d+)\s*$/;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export class UsageError extends Error {}

// ---------------------------------------------------------------------------
// Arguments and connection target

/**
 * @param {string[]} argv
 * @param {{ values: string[]; flags: string[] }} spec
 */
export function parseArgs(argv, spec) {
  /** @type {Record<string, string | boolean>} */
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    const [rawKey, inline] = arg.split(/=(.*)/s, 2);
    const key = rawKey.replace(/^--/, "");
    if (!rawKey.startsWith("--")) {
      throw new UsageError(`Unexpected argument: ${arg}`);
    }
    if (spec.flags.includes(key)) {
      // A bare flag means true. An inline value must say what it means:
      // "--allow-remote=false" turns the flag off, never on.
      if (inline === undefined || inline === "true" || inline === "1") {
        out[key] = true;
      } else if (inline === "false" || inline === "0") {
        out[key] = false;
      } else {
        throw new UsageError(
          `--${key} takes no value, or one of true, false, 1, 0 (got "${inline}")`,
        );
      }
    } else if (spec.values.includes(key)) {
      const value = inline ?? argv[(i += 1)];
      if (value === undefined || value === "") {
        throw new UsageError(`--${key} needs a value`);
      }
      out[key] = value;
    } else {
      throw new UsageError(`Unknown option: ${rawKey}`);
    }
  }
  return out;
}

/** The local Supabase database, on the port supabase/config.toml names. */
function defaultDbUrl() {
  let port = DEFAULT_DB_PORT;
  if (existsSync(SUPABASE_CONFIG)) {
    const toml = readFileSync(SUPABASE_CONFIG, "utf8");
    const section = /^\[db\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(toml);
    const match = section && /^\s*port\s*=\s*(\d+)\s*$/m.exec(section[1]);
    if (match) port = Number(match[1]);
  }
  return `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
}

/**
 * Picks the database URL and refuses anything that is not on this machine
 * unless --allow-remote is given. Agents and tests never pass it.
 *
 * @param {Record<string, string | boolean>} args
 */
export function resolveDbTarget(args) {
  const raw =
    typeof args["db-url"] === "string" ? args["db-url"] : defaultDbUrl();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError("--db-url is not a valid URL");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new UsageError("--db-url must start with postgresql://");
  }
  const host = url.hostname;
  const local = LOCAL_HOSTS.has(host) || /^127\.\d+\.\d+\.\d+$/.test(host);
  if (!local && args["allow-remote"] !== true) {
    throw new UsageError(
      `Refusing to connect to ${host}: only a database on this machine is allowed. ` +
        "Pass --allow-remote to read another database (never from an agent or a test).",
    );
  }
  return { url, local, label: `${host}:${url.port || 5432}` };
}

// ---------------------------------------------------------------------------
// Postgres wire protocol client (protocol 3.0, simple queries)

class PgError extends Error {
  /** @param {Record<string, string>} fields */
  constructor(fields) {
    super(fields.M ?? "database error");
    this.fields = fields;
  }
}

/**
 * @param {URL} url
 * @param {{ local: boolean }} options
 */
export async function connect(url, { local }) {
  const user = decodeURIComponent(url.username || "postgres");
  const password = decodeURIComponent(url.password || "");
  const database = decodeURIComponent(url.pathname.replace(/^\//, "")) || user;
  const port = Number(url.port || 5432);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const sslmode =
    url.searchParams.get("sslmode") ?? (local ? "disable" : "require");

  /** @type {net.Socket | tls.TLSSocket} */
  let socket = await new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });

  if (sslmode !== "disable") {
    const request = Buffer.alloc(8);
    request.writeInt32BE(8, 0);
    request.writeInt32BE(80877103, 4);
    const answer = await new Promise((resolve, reject) => {
      socket.once("data", (data) => resolve(String.fromCharCode(data[0])));
      socket.once("error", reject);
      socket.write(request);
    });
    if (answer === "S") {
      const plain = socket;
      socket = await new Promise((resolve, reject) => {
        const s = tls.connect({
          socket: plain,
          servername: net.isIP(host) ? undefined : host,
          rejectUnauthorized:
            sslmode === "verify-full" || sslmode === "verify-ca",
        });
        s.once("secureConnect", () => resolve(s));
        s.once("error", reject);
      });
    } else if (sslmode !== "prefer") {
      socket.destroy();
      throw new Error(`The server at ${host} does not accept SSL`);
    }
  }

  let buffer = Buffer.alloc(0);
  /** @type {Array<{ type: string; body: Buffer }>} */
  const queue = [];
  /** @type {((m: { type: string; body: Buffer } | Error) => void) | null} */
  let waiter = null;
  /** @type {Error | null} */
  let broken = null;

  const deliver = (/** @type {{ type: string; body: Buffer } | Error} */ m) => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      w(m);
    } else if (!(m instanceof Error)) {
      queue.push(m);
    }
  };
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 5) {
      const length = buffer.readInt32BE(1);
      if (buffer.length < 1 + length) break;
      const type = String.fromCharCode(buffer[0]);
      const body = buffer.subarray(5, 1 + length);
      buffer = buffer.subarray(1 + length);
      deliver({ type, body });
    }
  });
  const fail = (/** @type {Error} */ error) => {
    broken = error;
    deliver(error);
  };
  socket.on("error", fail);
  socket.on("close", () =>
    fail(new Error("The database closed the connection")),
  );

  /** @returns {Promise<{ type: string; body: Buffer }>} */
  const next = () =>
    new Promise((resolve, reject) => {
      const queued = queue.shift();
      if (queued) return resolve(queued);
      if (broken) return reject(broken);
      waiter = (m) => (m instanceof Error ? reject(m) : resolve(m));
    });

  const send = (/** @type {string} */ type, /** @type {Buffer} */ body) => {
    const header = Buffer.alloc(type ? 5 : 4);
    let offset = 0;
    if (type) header.write(type, offset++, "latin1");
    header.writeInt32BE(body.length + 4, offset);
    socket.write(Buffer.concat([header, body]));
  };
  const cstr = (/** @type {string} */ s) =>
    Buffer.concat([Buffer.from(s, "utf8"), Buffer.from([0])]);

  // Startup
  const params = [
    "user",
    user,
    "database",
    database,
    "application_name",
    "dockosha-migrations",
    "client_encoding",
    "UTF8",
  ];
  const version = Buffer.alloc(4);
  version.writeInt32BE(196608, 0);
  send("", Buffer.concat([version, ...params.map(cstr), Buffer.from([0])]));

  /** @type {{ nonce: string; clientFirstBare: string; serverSignature?: Buffer } | null} */
  let scram = null;
  for (;;) {
    const message = await next();
    if (message.type === "E") throw new PgError(parseFields(message.body));
    if (message.type === "Z") break;
    if (message.type !== "R") continue;
    const code = message.body.readInt32BE(0);
    if (code === 0) continue;
    if (code === 3) {
      send("p", cstr(password));
    } else if (code === 5) {
      const salt = message.body.subarray(4, 8);
      const inner = md5(password + user);
      send("p", cstr("md5" + md5(Buffer.concat([Buffer.from(inner), salt]))));
    } else if (code === 10) {
      const mechanisms = message.body.subarray(4).toString("utf8").split("\0");
      if (!mechanisms.includes("SCRAM-SHA-256")) {
        throw new Error("The server offers no supported sign-in method");
      }
      const nonce = randomBytes(18).toString("base64");
      const clientFirstBare = `n=*,r=${nonce}`;
      const first = Buffer.from(`n,,${clientFirstBare}`, "utf8");
      const length = Buffer.alloc(4);
      length.writeInt32BE(first.length, 0);
      send("p", Buffer.concat([cstr("SCRAM-SHA-256"), length, first]));
      scram = { nonce, clientFirstBare };
    } else if (code === 11 && scram) {
      const serverFirst = message.body.subarray(4).toString("utf8");
      const attrs = Object.fromEntries(
        serverFirst.split(",").map((part) => [part[0], part.slice(2)]),
      );
      if (!attrs.r?.startsWith(scram.nonce)) {
        throw new Error("The server's sign-in answer is not valid");
      }
      const salted = pbkdf2Sync(
        password.normalize("NFKC"),
        Buffer.from(attrs.s, "base64"),
        Number(attrs.i),
        32,
        "sha256",
      );
      const clientKey = hmac(salted, "Client Key");
      const storedKey = createHash("sha256").update(clientKey).digest();
      const finalWithoutProof = `c=biws,r=${attrs.r}`;
      const authMessage = `${scram.clientFirstBare},${serverFirst},${finalWithoutProof}`;
      const signature = hmac(storedKey, authMessage);
      const proof = Buffer.from(clientKey.map((b, i) => b ^ signature[i]));
      scram.serverSignature = hmac(hmac(salted, "Server Key"), authMessage);
      send(
        "p",
        Buffer.from(`${finalWithoutProof},p=${proof.toString("base64")}`),
      );
    } else if (code === 12 && scram?.serverSignature) {
      const v = /v=([^,]+)/.exec(message.body.subarray(4).toString("utf8"));
      if (!v || !Buffer.from(v[1], "base64").equals(scram.serverSignature)) {
        throw new Error("The server's sign-in signature is not valid");
      }
    } else {
      throw new Error(`Unsupported sign-in method (${code})`);
    }
  }

  /**
   * Runs one simple query (it may hold several statements) and returns the
   * rows of the last result as objects of strings (or null).
   *
   * @param {string} sql
   * @returns {Promise<Array<Record<string, string | null>>>}
   */
  const query = async (sql) => {
    send("Q", cstr(sql));
    /** @type {string[]} */
    let columns = [];
    /** @type {Array<Record<string, string | null>>} */
    let rows = [];
    /** @type {PgError | null} */
    let error = null;
    for (;;) {
      const { type, body } = await next();
      if (type === "T") {
        columns = parseRowDescription(body);
        rows = [];
      } else if (type === "D") {
        rows.push(parseDataRow(body, columns));
      } else if (type === "E") {
        error = new PgError(parseFields(body));
      } else if (type === "Z") {
        if (error) throw error;
        return rows;
      }
    }
  };

  const end = async () => {
    if (!broken) send("X", Buffer.alloc(0));
    socket.end();
  };

  return { query, end };
}

/** @param {string | Buffer} value */
function md5(value) {
  return createHash("md5").update(value).digest("hex");
}

/** @param {Buffer} key @param {string} text */
function hmac(key, text) {
  return createHmac("sha256", key).update(text).digest();
}

/** @param {Buffer} body */
function parseFields(body) {
  /** @type {Record<string, string>} */
  const fields = {};
  let offset = 0;
  while (offset < body.length && body[offset] !== 0) {
    const code = String.fromCharCode(body[offset]);
    const end = body.indexOf(0, offset + 1);
    fields[code] = body.subarray(offset + 1, end).toString("utf8");
    offset = end + 1;
  }
  return fields;
}

/** @param {Buffer} body */
function parseRowDescription(body) {
  const count = body.readInt16BE(0);
  const names = [];
  let offset = 2;
  for (let i = 0; i < count; i += 1) {
    const end = body.indexOf(0, offset);
    names.push(body.subarray(offset, end).toString("utf8"));
    offset = end + 1 + 18;
  }
  return names;
}

/** @param {Buffer} body @param {string[]} columns */
function parseDataRow(body, columns) {
  const count = body.readInt16BE(0);
  /** @type {Record<string, string | null>} */
  const row = {};
  let offset = 2;
  for (let i = 0; i < count; i += 1) {
    const length = body.readInt32BE(offset);
    offset += 4;
    if (length < 0) {
      row[columns[i]] = null;
    } else {
      row[columns[i]] = body.subarray(offset, offset + length).toString("utf8");
      offset += length;
    }
  }
  return row;
}

/** @param {unknown} error */
export function describeError(error) {
  if (error instanceof PgError) {
    const { M, D, H } = error.fields;
    return [M, D && `Detail: ${D}`, H && `Hint: ${H}`]
      .filter(Boolean)
      .join("\n");
  }
  if (error instanceof Error) {
    const code = /** @type {{ code?: string }} */ (error).code;
    if (code === "ECONNREFUSED") {
      return "Cannot reach the database. Is the local Supabase stack running (pnpm supabase:up)?";
    }
    return error.message;
  }
  return String(error);
}

// ---------------------------------------------------------------------------
// Migration files

/**
 * @typedef {{
 *   version: string;
 *   name: string;
 *   file: string;
 *   sql: string;
 *   requiresCore: string | null;
 * }} MigrationFile
 */

/**
 * Lists `<version>_<name>.sql` files in file-name order, the order Supabase
 * applies them in. Other files (a README, .gitkeep) are skipped.
 *
 * @param {string} dir
 * @returns {MigrationFile[]}
 */
function readMigrationFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => MIGRATION_FILE.test(file))
    .sort()
    .map((file) => {
      const [, version, name] = /** @type {RegExpExecArray} */ (
        MIGRATION_FILE.exec(file)
      );
      const sql = readFileSync(path.join(dir, file), "utf8");
      const firstLine = sql.split(/\r?\n/, 1)[0] ?? "";
      const requires = REQUIRES_CORE.exec(firstLine.trim());
      return {
        version,
        name,
        file,
        sql,
        requiresCore: requires ? requires[1] : null,
      };
    });
}

/** @param {string} text */
function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Splits a migration into statements the way the Supabase CLI does before it
 * stores them in its history table: on `;` outside quotes, dollar quotes,
 * comments and BEGIN ATOMIC ... END bodies; each statement trimmed and
 * stripped of trailing `;`; empty ones dropped.
 *
 * @param {string} sql
 */
function splitStatements(sql) {
  const statements = [];
  let start = 0;
  let i = 0;
  let atomicDepth = 0;
  const n = sql.length;
  const push = (/** @type {number} */ end) => {
    const statement = sql.slice(start, end).trim().replace(/;+$/, "");
    if (statement) statements.push(statement);
  };
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? n : end + 1;
    } else if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
    } else if (c === "'" || c === '"') {
      const escapes =
        c === "'" &&
        /[Ee]/.test(sql[i - 1] ?? "") &&
        !/[A-Za-z0-9_$]/.test(sql[i - 2] ?? "");
      i += 1;
      while (i < n) {
        if (escapes && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === c) {
          if (sql[i + 1] === c) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
    } else if (c === "$") {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64));
      if (tag && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? "")) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        i = close === -1 ? n : close + tag[0].length;
      } else {
        i += 1;
      }
    } else if (/[A-Za-z_]/.test(c) && !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? "")) {
      const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i, i + 64))?.[0];
      const lower = (word ?? c).toLowerCase();
      if (lower === "begin" && atomicDepth === 0) {
        const after = /^\s+atomic\b/i.exec(sql.slice(i + 5, i + 64));
        if (after) atomicDepth = 1;
      } else if (atomicDepth > 0 && lower === "end") {
        atomicDepth -= 1;
      } else if (atomicDepth > 0 && (lower === "case" || lower === "begin")) {
        atomicDepth += 1;
      }
      i += word ? word.length : 1;
    } else if (c === ";" && atomicDepth === 0) {
      push(i + 1);
      start = i + 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  push(n);
  return statements;
}

/** @param {string[]} statements */
function statementsDigest(statements) {
  return sha256(JSON.stringify(statements));
}

// ---------------------------------------------------------------------------
// History tables and drift

/**
 * @param {(sql: string) => Promise<Array<Record<string, string | null>>>} query
 * @param {string} table
 */
async function tableExists(query, table) {
  const [row] = await query(`select to_regclass('${table}') is not null as ok`);
  return row?.ok === "t";
}

/**
 * @typedef {{
 *   stream: "core" | "premium";
 *   kind: "pending" | "missing-file" | "changed" | "misordered" | "requires-core" | "no-history";
 *   version?: string;
 *   file?: string;
 *   message: string;
 * }} Finding
 */

/**
 * @typedef {{
 *   stream: "core" | "premium";
 *   dir: string;
 *   files: MigrationFile[];
 *   applied: Map<string, { name: string | null; digest: string | null }>;
 *   historyExists: boolean;
 *   pending: MigrationFile[];
 *   findings: Finding[];
 * }} StreamState
 */

/**
 * Compares one stream's files with its history.
 *
 * @param {"core" | "premium"} stream
 * @param {string} dir
 * @param {MigrationFile[]} files
 * @param {Map<string, { name: string | null; digest: string | null }>} applied
 * @param {boolean} historyExists
 * @param {(file: MigrationFile) => string} digestOf
 * @returns {StreamState}
 */
function compareStream(stream, dir, files, applied, historyExists, digestOf) {
  /** @type {Finding[]} */
  const findings = [];
  const fileVersions = new Set(files.map((f) => f.version));
  const pending = files.filter((f) => !applied.has(f.version));
  const appliedVersions = [...applied.keys()].sort();
  const newestApplied = appliedVersions.at(-1);

  for (const file of pending) {
    findings.push({
      stream,
      kind: "pending",
      version: file.version,
      file: file.file,
      message: "not applied",
    });
    if (newestApplied && newestApplied > file.version) {
      findings.push({
        stream,
        kind: "misordered",
        version: file.version,
        file: file.file,
        message: `not applied, but a newer migration (${newestApplied}) is`,
      });
    }
  }
  for (const version of appliedVersions) {
    if (!fileVersions.has(version)) {
      const name = applied.get(version)?.name;
      findings.push({
        stream,
        kind: "missing-file",
        version,
        file: name ? `${version}_${name}.sql` : version,
        message: "applied, but its file is gone",
      });
    }
  }
  for (const file of files) {
    const record = applied.get(file.version);
    if (!record) continue;
    if (record.digest !== null && record.digest !== digestOf(file)) {
      findings.push({
        stream,
        kind: "changed",
        version: file.version,
        file: file.file,
        message: "the file differs from what was applied",
      });
    }
  }
  return { stream, dir, files, applied, historyExists, pending, findings };
}

/**
 * Reads both streams inside a read-only transaction and returns their state.
 *
 * Core "changed" compares the statements Supabase stored for a version with
 * the file split the same way (see splitStatements); a version with no
 * stored statements is not compared. Premium "changed" compares the sha256
 * of the file with the checksum the add-on runner recorded.
 *
 * @param {{ query: (sql: string) => Promise<Array<Record<string, string | null>>> }} client
 * @param {{ premiumDir?: string }} options
 */
export async function inspect(client, { premiumDir }) {
  const { query } = client;
  await query("begin transaction read only");
  try {
    const coreFiles = readMigrationFiles(CORE_MIGRATIONS_DIR);
    const coreHistory = await tableExists(query, CORE_HISTORY);
    /** @type {Map<string, { name: string | null; digest: string | null }>} */
    const coreApplied = new Map();
    if (coreHistory) {
      const rows = await query(
        `select version, name, array_to_json(statements)::text as statements from ${CORE_HISTORY}`,
      );
      for (const row of rows) {
        const statements = row.statements
          ? /** @type {string[]} */ (JSON.parse(row.statements))
          : null;
        coreApplied.set(String(row.version), {
          name: row.name,
          digest: statements ? statementsDigest(statements) : null,
        });
      }
    }
    const core = compareStream(
      "core",
      CORE_MIGRATIONS_DIR,
      coreFiles,
      coreApplied,
      coreHistory,
      (file) => statementsDigest(splitStatements(file.sql)),
    );
    if (!coreHistory) {
      core.findings.unshift({
        stream: "core",
        kind: "no-history",
        message: `${CORE_HISTORY} does not exist: no Core migration is recorded`,
      });
    }

    /** @type {StreamState | null} */
    let premium = null;
    if (premiumDir) {
      const dir = path.join(path.resolve(premiumDir), "supabase", "migrations");
      if (!existsSync(dir)) {
        throw new UsageError(`No supabase/migrations folder in ${premiumDir}`);
      }
      const files = readMigrationFiles(dir);
      const history = await tableExists(query, ADDON_HISTORY);
      /** @type {Map<string, { name: string | null; digest: string | null }>} */
      const applied = new Map();
      if (history) {
        const rows = await query(
          `select version, name, checksum from ${ADDON_HISTORY}`,
        );
        for (const row of rows) {
          applied.set(String(row.version), {
            name: row.name,
            digest: row.checksum,
          });
        }
      }
      premium = compareStream("premium", dir, files, applied, history, (file) =>
        sha256(file.sql),
      );
      const coreFileVersions = new Set(coreFiles.map((f) => f.version));
      for (const file of files) {
        if (!file.requiresCore) {
          premium.findings.push({
            stream: "premium",
            kind: "requires-core",
            version: file.version,
            file: file.file,
            message:
              "its first line does not say `-- requires-core: <version>`",
          });
        } else if (!coreApplied.has(file.requiresCore)) {
          const known = coreFileVersions.has(file.requiresCore)
            ? "is not applied"
            : "has no file in this checkout and is not applied";
          premium.findings.push({
            stream: "premium",
            kind: "requires-core",
            version: file.version,
            file: file.file,
            message: `needs Core ${file.requiresCore}, which ${known}`,
          });
        }
      }
    }
    return { core, premium };
  } finally {
    await query("rollback");
  }
}

/** @param {string} message */
export function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
