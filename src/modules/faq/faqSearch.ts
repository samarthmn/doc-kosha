export const FAQ_SEARCH_MAX_LENGTH = 100;

export const normalizeFaqText = (value: string): string =>
  value.toLowerCase().replace(/[’‘]/gu, "'").replace(/\s+/gu, " ").trim();

export const parseFaqQuery = (raw: string): string[] => {
  const normalized = normalizeFaqText(raw.slice(0, FAQ_SEARCH_MAX_LENGTH));
  return normalized ? normalized.split(" ") : [];
};

export const faqItemMatches = (
  item: { q: string; a: string },
  words: readonly string[],
): boolean => {
  if (words.length === 0) return true;
  const haystack = normalizeFaqText(`${item.q} ${item.a}`);
  return words.every((word) => haystack.includes(word));
};

const toBaseId = (question: string): string => {
  const base = question
    .toLowerCase()
    .replace(/['’‘]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  if (!base) return "q";
  return /^\p{N}/u.test(base) ? `q-${base}` : base;
};

export const createFaqItemIds = (questions: readonly string[]): string[] => {
  const used = new Set<string>();
  return questions.map((question) => {
    const base = toBaseId(question);
    let id = base;
    for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`;
    used.add(id);
    return id;
  });
};
