# DocKosha documentation

The help pages that the app serves at `/docs`. They are part of the main app,
so they are built and released with it and need no hosting project or domain of
their own.

## Where things are

- `content/docs/`: the pages, as MDX, with a `meta.json` for the order of each
  section.
- `scripts/`: copies the operator documents from the repository-root `docs/`
  directory into generated `(synced-content)` groups.
- `../source.config.ts`, `../src/app/docs/`, `../src/modules/docs/` and
  `../src/app/api/docs-search/`: the pages, their layout and their search.

## Run locally

From the repository root, `pnpm dev` and open `http://localhost:3000/docs`.
`pnpm docs:prepare` runs by itself before `dev`, `build` and `typecheck`.

## Canonical content

`scripts/repo-docs-manifest.mjs` maps the public operator documents in
`../docs/` to pages under `content/docs/self-hosting/` and
`content/docs/reference/`. `scripts/sync-repo-docs.mjs` injects frontmatter and
rewrites links between manifest-managed documents. Generated pages are build
artifacts; edit the repository-root Markdown files instead. A missing source is
an error. Root documents remain plain CommonMark so they render in repository
viewers and here. `pnpm test:docs` tests the copying.
