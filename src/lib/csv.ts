// CSV cells for files people open in a spreadsheet. A cell that starts like a
// formula (=, +, -, @, a tab, a carriage return or a line feed, also after
// leading spaces) gets a leading ' so the spreadsheet shows it as text
// ("CSV injection"). The check runs on the NFKC form, so fullwidth and small
// forms such as "＝" count; the cell keeps the text as written.
const FORMULA_START = /^[=+\-@\t\r\n]/;
const SPACED_FORMULA_START = /^\s*[=+\-@]/;

type CellText = { text: string; isNumber: boolean };

const toCellText = (value: unknown): CellText => {
  if (value === null || value === undefined)
    return { text: "", isNumber: false };
  if (typeof value === "string") return { text: value, isNumber: false };
  if (typeof value === "number") {
    return { text: String(value), isNumber: Number.isFinite(value) };
  }
  if (typeof value === "bigint") return { text: String(value), isNumber: true };
  if (typeof value === "boolean")
    return { text: String(value), isNumber: false };
  if (value instanceof Date) {
    return {
      text: Number.isNaN(value.getTime()) ? "" : value.toISOString(),
      isNumber: false,
    };
  }
  try {
    return { text: JSON.stringify(value) ?? "", isNumber: false };
  } catch {
    return { text: String(value), isNumber: false };
  }
};

const startsLikeFormula = (text: string): boolean => {
  const normalized = text.normalize("NFKC");
  return (
    FORMULA_START.test(normalized) || SPACED_FORMULA_START.test(normalized)
  );
};

/**
 * One quoted CSV cell. Quotes are doubled; commas and line breaks stay inside
 * the quotes. A real number is written as it is (-5 is a value, not a formula).
 */
export const escapeCsvCell = (value: unknown): string => {
  const { text, isNumber } = toCellText(value);
  const safe = !isNumber && startsLikeFormula(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
};

/** Rows of cells as CSV: commas between cells, a line feed after each row. */
export const toCsv = (rows: unknown[][]): string =>
  rows.length === 0
    ? ""
    : `${rows.map((row) => row.map(escapeCsvCell).join(",")).join("\n")}\n`;
