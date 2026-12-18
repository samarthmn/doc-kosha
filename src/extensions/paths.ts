/**
 * Path patterns for add-on routes (/api/x/<path>) and screens (/x/<path>).
 * A pattern is "/"-separated segments; each is a literal or a `:name`
 * parameter. Matching is exact: same number of segments, literals equal.
 */

type PathSegment =
  { kind: "literal"; value: string } | { kind: "param"; name: string };

export type CompiledExtensionPath = readonly PathSegment[];

const LITERAL_SEGMENT = /^[A-Za-z0-9._-]+$/u;
const PARAM_SEGMENT = /^:([A-Za-z][A-Za-z0-9_]*)$/u;
const MAX_SEGMENTS = 16;

/** Compiles a pattern, or returns null when it is not valid. */
export const compileExtensionPath = (
  pattern: string,
): CompiledExtensionPath | null => {
  if (pattern.length === 0) return null;
  const parts = pattern.split("/");
  if (parts.length > MAX_SEGMENTS) return null;
  const names = new Set<string>();
  const compiled: PathSegment[] = [];
  for (const part of parts) {
    const param = PARAM_SEGMENT.exec(part);
    if (param) {
      const name = param[1];
      if (names.has(name)) return null;
      names.add(name);
      compiled.push({ kind: "param", name });
      continue;
    }
    if (!LITERAL_SEGMENT.test(part) || part === "." || part === "..") {
      return null;
    }
    compiled.push({ kind: "literal", value: part });
  }
  return compiled;
};

/** The parameters when the segments match the pattern, otherwise null. */
export const matchExtensionPath = (
  compiled: CompiledExtensionPath,
  segments: readonly string[],
): Record<string, string> | null => {
  if (compiled.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < compiled.length; index += 1) {
    const part = compiled[index];
    const segment = segments[index];
    if (typeof segment !== "string" || segment.length === 0) return null;
    if (part.kind === "literal") {
      if (part.value !== segment) return null;
    } else {
      params[part.name] = segment;
    }
  }
  return params;
};
