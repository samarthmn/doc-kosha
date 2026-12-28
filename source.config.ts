import { defineConfig, defineDocs } from "fumadocs-mdx/config";

// The help pages at /docs. `pnpm docs:prepare` copies the operator documents
// from docs/ into this folder and writes the generated index to .source/.
export const docs = defineDocs({
  dir: "docs-site/content/docs",
});

export default defineConfig();
