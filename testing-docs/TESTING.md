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

## Local seed

`pnpm seed:local` fills the local stack with a fixed set of people and
workspaces for trying the app by hand:

- the workspaces Seed Free, Seed Essential, Seed Plus and Seed Max, on the
  plans `free`, `essential`, `plus` and `max`, written straight to
  `workspace_subscriptions` as the test helpers do (no Stripe);
- their owner `owner@seed.test`, and the teammate `teammate@seed.test`, a
  member of the three paid workspaces (a Free workspace holds its owner only);
- the outside viewers `ana@alpha.test`, `ben@alpha.test` and `cleo@beta.test`,
  who belong to no workspace.

Every row has a fixed id, so a second run creates nothing. Each run prints how
many users, workspaces, subscriptions and members it created, updated and left
unchanged; a seeded name, plan or access level changed by hand is put back.
Sign in as the owner or the teammate at `http://localhost:3000/auth/sign-in`;
the code arrives in Mailpit. The app opens a person's first workspace: Seed
Free for the owner, Seed Essential for the teammate.

The seed reads its target from `NEXT_PUBLIC_SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` when they are set in the shell, and otherwise from
`supabase status`; it loads no `.env*` file. It refuses a Supabase whose host
is not `localhost` or `127.0.0.1` unless `DOCKOSHA_SEED_ALLOW_REMOTE=1` is set,
which only the owner does. It writes database rows only, no files, and
`pnpm dev:backend:reset` removes them with everything else.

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
tests. `pnpm e2e` also skips tests tagged `@engine`; `pnpm e2e:engine` runs
only those. Maintainers with `doc-kosha-private` use its documented
sample-test entry points; missing fixtures or private packages are errors, not
skips.

## Pull request checks

Every pull request, from this repository or from a fork, runs six checks in
the `CI` workflow (`.github/workflows/ci.yml`). They also run on every push to
`staging` and `main`, and on no other event; on a push to any other branch
they are listed as skipped, and the pull request's own run is the one that
passes or fails. Each check is a separate job, so one failure never hides
another.

| Check                      | What it runs                                                                                                                        | Time limit      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `Lint`                     | `pnpm lint`                                                                                                                         | 20 minutes      |
| `Typecheck`                | `pnpm typecheck`                                                                                                                    | 20 minutes      |
| `Unit tests`               | `pnpm test:unit`                                                                                                                    | 20 minutes      |
| `Build`                    | `pnpm build`                                                                                                                        | 20 minutes      |
| `E2E 1 of 2`, `E2E 2 of 2` | starts local Supabase, MinIO and Mailpit, installs Chromium, WebKit and `pdftotext`, then runs half of the default Playwright suite | 45 minutes each |

Mark exactly these six check names as required on `staging` and `main`:
`Lint`, `Typecheck`, `Unit tests`, `Build`, `E2E 1 of 2` and `E2E 2 of 2`.

The two `E2E` jobs run at the same time and are the same job, each with half of
the test files (`playwright test --shard`), so the suite stays well inside the
time limit. One part failing does not stop the other. The unit suite runs in
its own check only.

To run them locally, run the same commands from this checkout: `pnpm lint`,
`pnpm typecheck`, `pnpm test:unit` and `pnpm build`. For `E2E`, start the
local services with `pnpm dev:backend:up`, install the browsers once with
`pnpm exec playwright install --with-deps chromium webkit` (the system
packages need `sudo`), install `pdftotext` (`poppler-utils` on Debian and
Ubuntu), stop any server on port 3000, and run `pnpm e2e`.
Playwright then builds and starts the app itself. CI runs each check in a
fresh checkout with no `.env.local`, using the placeholder settings written in
the workflow; `E2E` replaces the Supabase URL and keys with the ones that
`supabase start` prints.

The checks run code from the pull request, so they hold nothing a fork could
take:

- No job uses a secret, a deployment environment or `pull_request_target`, and
  the workflow token can only read the repository. No step is built from pull
  request text such as its title or branch name.
- Checkout keeps no credentials (`persist-credentials: false`), and Node.js
  setup configures no registry and no cache, so a fork cannot leave a cache
  for a later run to trust.
- Every action is pinned to a full commit SHA, the same commit the rest of the
  workflow uses.
- Dependencies install with `pnpm install --frozen-lockfile --ignore-scripts`:
  the locked versions only, from npmjs.com with no token, and no install
  scripts.

`E2E` uses the Supabase CLI 2.39.2, like the maintainer job, so a new migration
must apply cleanly on that version. Like `pnpm e2e`, it skips tests
tagged `@engine`. Those are the engine browser suite, which the maintainer job
runs with `pnpm e2e:engine`. A test that needs a DocYantra build newer than the
locked release must carry the tag too, so that it runs only with
`pnpm e2e:engine` on a local engine build (see
[Local engine builds](#local-engine-builds)) and never in the six checks.

The format check, the engine unit gate and the licence audit are not among the
five; they stay in the maintainer jobs. The audit-tool tests run in the public
source job and the maintainer jobs, and the database tests
(`supabase test db --local`) run locally.
`scripts/audit-tools.test.mjs` and `tests/unit/engine/package-freshness.test.ts`
pin the five jobs and the rules above, so change them together with the
workflow.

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

### Projects, the core flow and accessibility

Playwright has three projects. `chromium` (Desktop Chrome) runs every test.
`phone` (Pixel 7, also Chromium) and `webkit` (Desktop Safari) run only the
tests tagged `@promise-flow`, in `tests/e2e/promise-core-flow.spec.ts`: for a
document link and a room link, an outside viewer passes the email gate by
keyboard alone and reads, the owner sees the view and its reading time in
analytics, and the view alert reaches Mailpit. The viewers are the seed's
outside viewers, but the test makes its own workspace and does not need the
seed. `@promise-flow` is not `@core`, so `pnpm e2e:core` stays on desktop
Chrome, while `pnpm e2e` runs all three projects. To run only the core flow,
use `pnpm exec playwright test --grep @promise-flow`, adding
`--project webkit` for one project.

The core flow checks the gate and the viewer with axe, through the dev
dependency `@axe-core/playwright` (MPL-2.0, used only by tests), with the
WCAG 2.1 A and AA rules. `expectNoA11yViolations(page, label)` in
`tests/e2e/helpers/a11y.ts` runs the check and fails with each rule id and
the element it found.

WebKit needs its browser and its system libraries:
`pnpm exec playwright install --with-deps webkit` (the system packages need
`sudo`). Without the libraries WebKit does not start, and the `webkit` project
fails while the other two still run.

## Database tests

Run `supabase test db --local` against the local stack. Database tests should
assert RLS, ownership, membership, document and link access, retention,
analytics privacy, and storage metadata. Apply all migrations before running
the suite; a partially migrated database is not a valid test environment.

## Provider expectations

DocYantra is the mandatory direct `0.0.29` dependency (open source, AGPL-3.0-or-later) and handles the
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
test artifacts; use synthetic documents instead. The
[pull request checks](#pull-request-checks) and the maintainer checks install
the four DocYantra packages from npmjs.com with no token, and the workflow uses
no repository secrets; the public source job installs nothing. The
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
