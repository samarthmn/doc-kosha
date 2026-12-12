# Testing DocKosha

DocKosha has one public unit suite and one default Playwright suite. Independent
tests remain with the public application source. Tests that depend on the 49
downloaded samples and their dependent tests live outside this repository in
the private local companion; authorized maintainers run them through the
private companion repository. There is no private DocKosha application mirror.

Installing the application needs no credentials: every dependency, the four
DocYantra packages included, installs from npmjs.com with no token. The
sample-dependent tests need the private companion and are for authorized
maintainers only.

## Local prerequisites

- Node.js 24.x
- pnpm 11.25.0
- Docker and the Supabase CLI for database and browser flows
- A local `.env.local` based on `env.example`; never commit it

Install dependencies and start the local services:

```bash
pnpm install
pnpm dev:backend:up
```

## Commands

```bash
pnpm format
pnpm lint
pnpm typecheck
pnpm test:unit
pnpm test:audit-tools
pnpm build
pnpm e2e
supabase test db --local
```

`pnpm e2e` runs the unit suite and the default Playwright suite. Playwright
uses `PLAYWRIGHT_BASE_URL`, defaulting to `http://localhost:3000`, and reads
test mail from `MAILPIT_BASE_URL`, defaulting to `http://localhost:54324`.
Default engine discovery and Playwright discovery exclude sample-dependent
tests. Maintainers with `doc-kosha-private` use its documented sample-test
entry points; missing fixtures or private packages are errors, not skips.

## Local engine builds

To test the app on a DocYantra build that is not released yet, swap a local
build into `node_modules` and back. Run these from this checkout:

```bash
pnpm engine:local                  # build ../doc-yantra and install it
pnpm engine:local --yantra <path>  # build another doc-yantra checkout
pnpm engine:status                 # "release <version>" or "local <commit>" for each package
pnpm test:engine                   # the engine gate, now on the local build
pnpm engine:release                # put the locked release back
```

- `pnpm engine:local` runs the doc-yantra checkout's `scripts/pack-local.sh`
  into `tmp/local-engine/`. That builds both WebAssembly engines and the
  adapter, so it takes 3 to 4 minutes and needs DocYantra's build tools. A
  relative `--yantra` path is relative to this checkout.
- It refuses a build that does not hold exactly the four packages, whose
  tarballs do not match the `local-engine.json` that `pack-local.sh` writes, or
  whose version differs from the one `pnpm-lock.yaml` pins. The local packages
  keep the pinned version, so `pnpm test:engine` and its package freshness
  checks still apply. `engine:status` notes a build made with uncommitted
  changes.
- It never changes `package.json` or `pnpm-lock.yaml`. pnpm installs package
  files as hard links into its store, so the swap never writes into them: it
  deletes each of the four package folders and moves the unpacked build into
  its place, with a `.dockosha-local-engine.json` marker naming the doc-yantra
  commit.
- `pnpm engine:release` deletes the four folders, reinstalls them from the
  lockfile with `pnpm install --frozen-lockfile --no-optimistic-repeat-install`,
  and removes `tmp/local-engine/`. A plain `pnpm install` answers "Already up to
  date" and leaves a local build in place.
- Restart `pnpm dev`, or rebuild, after either command. Never point a committed
  dependency at a local build with `file:` or `link:`.

## Unit coverage

Unit tests cover the application contracts that do not need a browser or a
database, including:

- access gates, link resolution, expiry, revocation, one-time-open behavior,
  allowlists, blocklists, and NDA state;
- workspace membership, roles, entitlement checks, billing calculations, free
  plan limits, bandwidth, storage, and document-version retention;
- upload conflict resolution, conversion claims, original-file fallback,
  downloads, watermarking, redaction, and typed engine errors;
- privacy-first analytics, consent, replay exclusions, HTTP-only cookies, and
  public-link identity handling;
- accessibility and layout contracts for authentication, onboarding, viewers,
  settings, public gates, comments, Q&A, and responsive navigation;
- provider capability checks, fail-closed unsupported operations, bounded
  inputs, and generated PDF metadata; and
- docs, license, manifest, and audit-tool contracts where an existing test
  already covers them.

Preserve existing tests when changing implementation. Repoint an assertion
when a public name or path changes; do not add a new test case merely to
replace a stale edition label.

## Playwright coverage

The default browser suite uses a local Supabase database, local object storage,
and Mailpit. It covers sign-in, onboarding, workspace and data-room access,
uploads, document viewing, public links and gates, watermark/download controls,
analytics, comments, Q&A, billing and plan limits, versioning, settings, custom
domains, notifications, and responsive accessibility behavior.

Use isolated workspaces and small generated fixtures. Do not use customer data,
external conversion services, or real credentials. The private sample suite is
the sole exception to the default suite's fixture rule and requires authorized
private provider access. Generated fixtures and screenshots belong under the
repository `tmp/` directory and must be removed after the run.

## Database tests

Run `supabase test db --local` against the local stack. Database tests should
assert RLS, ownership, membership, document and link access, retention,
analytics privacy, and storage metadata. Apply all migrations before running
the suite; a partially migrated database is not a valid test environment.

## Provider expectations

DocYantra is the mandatory direct `0.0.28` dependency (open source, AGPL-3.0-or-later) and handles the
document-processing operations within its validated envelope. Package and
capability failures must produce typed failures and fail closed; there is no
provider-selection variable or fallback provider.

Every document-processing test must assert the typed result or the documented
original-file fallback. Never accept a partial conversion, dropped visible
content, an unmarked watermarked download, or a redaction implemented only as
a visual cover.

## CI and review

Run the focused test for a changed area first, then the commands in the
[README](../README.md). CI uses synthetic local configuration and does not access
customer data or use engine package/source contents as fixtures or published
test artifacts; use synthetic documents instead. The maintainer checks install
the four DocYantra packages from npmjs.com with no token, and the workflow uses
no repository secrets; public source CI installs nothing. The
same public repository workflow supports a manual `run_maintainer_engine`
opt-in, default false, protected by the `maintainer-engine-ci` environment and
restricted to GitHub's default branch (`staging` in the documented workflow).
The protected environment's branch rules must permit `staging` while retaining
its approval protections. Run the maintainer checks and verify the staging
deployment before merging a release PR from `staging` into `main`, which
triggers production deployment once Vercel's Git integration is configured.
See the [branch and release workflow](../CONTRIBUTING.md#branch-and-release-workflow).

A change is ready for review when the relevant focused checks and the full
public checks pass, the docs match the code, and no secrets or generated files
are included.
