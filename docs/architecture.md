# Architecture

DocKosha is one public-source Next.js 16 application using the App Router and TypeScript.
The Next.js server renders the UI, serves API routes, and runs server-side
application logic. There is no required separate backend service.

## Main components

| Component                    | Responsibility                                                                                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Next.js application          | Routes, UI composition, API adapters, authentication boundaries, and server logic                                                                                                   |
| Supabase Postgres            | Workspaces, documents, links, gates, memberships, billing metadata, and audit records                                                                                               |
| S3-compatible storage        | Original uploads, converted PDFs, and branding assets                                                                                                                               |
| SMTP                         | One-time passcodes, invitations, NDA notifications, and lifecycle mail                                                                                                              |
| Document-processing provider | Open-source DocYantra dependency (AGPL-3.0-or-later) used by every DocKosha build for PDF/Office conversion, merge, watermark burn-in, page counting, CSV conversion, and redaction |

The dependency direction is `src/app` → `src/modules` → `src/server`/`src/lib`.
Route files compose components and modules; domain logic belongs in feature
modules; `src/server` contains framework-agnostic adapters; and `src/lib`
contains shared primitives such as environment validation and Supabase helpers.
Server-only code does not import React. IO boundaries use Zod validation.

## Tenant isolation and access

Postgres row-level security is the tenant-isolation boundary. Workspace owners
have full control. Other members receive `none`, `viewer`, or `editor` access
for documents and data rooms, with explicit room grants where needed.
Authenticated routes also enforce access in
`src/app/(authenticated)/layout.tsx`; unauthenticated users are redirected to
sign-in. Public-link routes perform gate checks on the server because viewers
have no Supabase session.

The service-role client is reserved for public flows, secret operations,
multi-step orchestration, and integrations. Every server route validates input,
stays thin, and never exposes service-role credentials to the browser.

## Storage and document delivery

Postgres stores metadata and S3-compatible storage stores bytes. A document may
have an original upload and a converted PDF. The viewer selects a converted
asset only when its conversion status is `completed`; otherwise it serves the
original file. Watermarked downloads use a successfully transformed PDF and
fail closed when watermarking cannot complete.

## Provider boundary

Document processing in DocKosha Cloud uses
`packages/provider-interface/src/index.ts`. The DocYantra adapter is the
application's mandatory direct engine dependency for every build;
provider-specific
implementation details remain isolated behind that contract.

DocYantra is the mandatory direct `0.0.31` dependency for document processing and is open source under AGPL-3.0-or-later.
It provides the validated PDF and Office conversion, merge, watermark, page
count, and redaction operations. Work outside its documented envelope returns a
typed failure and never falls back to a lower-fidelity converter.

Page text and page images are optional engine operations. The pinned `0.0.31`
release offers both. With an engine that does not, both services answer
`engine_unsupported`.

- `pageText.ts` returns only text a reader can see, and `pageImages.ts` lists
  the pictures embedded in each page. Both read the permitted rendition, never
  an original Office upload.
- A page without usable text carries one `reason`: `damaged`, `too_complex`,
  `unsupported`, `visibility_unclear`, `scan`, `unknown_letters` or `no_text`.
  When it is not certain what a reader sees on a page, that page gives no text.
- `hasCommentText` says that a comment or form field on the page has text. That
  text is not returned.
- A batch of pages that is over an engine limit, or crashes the engine, is split
  in half, down to one page. A page that still fails ends as `too_complex`, and
  the others are read. After 24 crashes the read gives up. A timeout is not
  split: waiting for a busy engine counts toward it, so it says nothing about
  the pages.
- Page text is cached per document version under the kind `page_text_3`. The
  number goes up when the rules for visible text change, so older stored text
  is never used again.

## Optional add-on

DocKosha builds and runs on its own. Paid features live in a separate,
optional add-on, and the public app reaches it only through one seam: the
types in `packages/extension-api` (`@dockosha/extension-api`) and the
registry in `src/extensions/`.

The app imports two entry points, `@dockosha/premium/server` and
`@dockosha/premium/client`. Each exports one `manifest`.

- **No add-on.** Both names resolve to an empty stub in
  `src/extensions/none/` whose `manifest` is `null`. Every extension point is
  empty: no routes, no screens, nothing in a slot. A public checkout has no
  unresolved import and shows no button that leads nowhere.
- **Add-on linked.** Both names resolve to the add-on's built files in
  `.premium/` at the repository root. The folder is gitignored, holds built
  JavaScript only, and is never part of the public source: the manifest and
  export checks reject `.premium/` and any `doc-kosha-premium` path.

`next.config.ts` picks the target once, at start, for webpack (`pnpm build`)
and Turbopack (`pnpm dev`): `.premium/` when it holds `dockosha-addon.json`,
`server.js` and `client.js`, otherwise the stub. `tsconfig.json` maps the
same names to `.premium/` first and the stub second.

The extension API is at version 4. The registry checks the manifest before
using any of it. When `apiVersion` differs from `EXTENSION_API_VERSION` (an
add-on built for version 3, for example), or a version-1 point is malformed,
it logs the reason once and the app behaves as if no add-on were linked. A
malformed entry of a point that a later version added is dropped and logged once,
and the rest of the add-on loads; dropping an entry can only remove a
control or a handler, never grant access.

### The extension points

| Point                | Where in the app                                                                                                                                                                                                                                 | Without an add-on |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| Routes               | `/api/x/<path>`, and `/api/v1/<path>` (the REST API) for routes with `prefix: "v1"`                                                                                                                                                              | 404               |
| Screens              | `src/app/(authenticated)/x/[...path]/page.tsx` serves `/x/<path>` to signed-in members                                                                                                                                                           | not found         |
| Slots                | `<ExtensionSlot id="…" />` for `audit-log.actions`, `settings.tabs`, `data-room.actions`, `document.actions`, `data-rooms.actions`, `documents.list-actions`, `data-rooms.row-actions`, `documents.row-actions` and `document.redaction-actions` | renders nothing   |
| Panel                | `src/extensions/panel/` draws one component beside the pages of files                                                                                                                                                                            | nothing, no tab   |
| Server hooks         | `runExtensionHook(point, …)`: room created, upload finished, document replaced, deleted or redacted, access changed, link disabled, job dead or cancelled, subscription changed, workspace deleted                                               | does nothing      |
| Job handlers         | `getExtensionJobHandler(type)`; the app's own job types come first                                                                                                                                                                               | none              |
| Emails               | `getExtensionEmail(id)`, or the host's `sendEmail`                                                                                                                                                                                               | none              |
| Viewer text          | `viewerMessages` in English, French, Spanish and German                                                                                                                                                                                          | empty             |
| Billing events       | `runExtensionBillingEventHandler(event)`, after the app's own webhook work                                                                                                                                                                       | none              |
| Well-known documents | `src/app/.well-known/[...path]/route.ts` serves `/.well-known/<path>` from `wellKnown`, without a session                                                                                                                                        | 404               |
| Audit names          | `auditActions`: the names of the add-on's own entries on the audit screen and in exports                                                                                                                                                         | none              |

`src/extensions/server.ts` holds the server side and
`src/extensions/client.tsx` the browser side. A hook that throws or takes
longer than five seconds is logged and Core carries on; a route that throws
answers 500; a slot or screen that fails to render is replaced by nothing or by
an error message. A billing event handler that throws or takes longer than
15 seconds makes the webhook answer 500, so the payment provider sends the
event again. Add-on routes and screens get a host object from the app
(signed-in user, database clients, paid-feature check, email), so an add-on
never imports app code. The host's paid-feature check fails closed.

Version 2 adds Core services to the host: data rooms, folders, documents and
uploads, sharing links and their access lists, analytics, page text, page
images, room inventories and redaction suggestions, plus background jobs,
rate limits, audit rows and billing. Each service call names a caller: the
workspace, the member whose rights apply, and the actor the audit log
records (the member, an API key or a delegated agent). The app checks that
member's current rights on every call, so an add-on can narrow what a member
may do but never widen it. Services answer a result, never an exception, for
an expected refusal.

Version 3 adds what AI features and connected assistants need: the files of a
document, folder, room or the library in pages, one step that renames and
moves a file, one drawn page, places of phrases, visits by day, a rights
check, the paid period, and a name for the `agent` actor. Three members take
no caller, because they serve work that no member asked for
(`documentVersions.current`, `billing.readForWorkspace` and
`audit.recordForWorkspace`). They give access to no file.

A paid feature's switch is the same for every workspace. A slot entry with
`hiddenUntilEnabled` shows only while the switch is on.

The `workspace.deleted` hook is the one hook that is repeated: the caller uses
`deliverExtensionHook`, which says whether the handler succeeded.

An add-on's audit entries carry `addon: <id>` in their metadata. Their action
key is `addon.<event type>` and their resource kind `addon.<resource type>`,
so they never pass for Core's. `src/extensions/auditLabels.ts` finds their
names.

`src/extensions/hostServices.ts` lends each member straight from the Core
module that owns it, loaded on first use, and adds no rules of its own
beyond adapting argument shapes:

| Host member                                                    | Core                                                                                                                           |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `features.access`                                              | `getFeatureAccess` (eligible, installed, enabled, allowed)                                                                     |
| `services.rights`                                              | `callerHasPermission` in `src/server/serviceCaller.ts`                                                                         |
| `services.rooms`                                               | `src/modules/data-rooms/server/roomService.ts`                                                                                 |
| `services.folders`                                             | `src/modules/documents/server/organize.ts`                                                                                     |
| `services.documents`                                           | `documentService.ts`, `scopeList.ts`, `organize.ts`, `startUpload.ts` and `finishUpload.ts` in `src/modules/documents/server/` |
| `services.links`, `services.linkAccess`                        | `linkService.ts` and `linkAccessService.ts` in `src/modules/public-links/server/`                                              |
| `services.analytics`                                           | `analyticsReadService` in `analyticsRead.ts`, and `visits.ts`, in `src/modules/advanced-analytics/server/`                     |
| `services.text`, `services.pagePicture`, `services.pageImages` | `derivedContent.ts`, `pageText.ts`, `pagePicture.ts` and `pageImages.ts` in `src/modules/documents/server/`                    |
| `services.inventory`                                           | `startRoomInventory` and `readRoomInventory` (the `room.inventory` job)                                                        |
| `jobs`                                                         | `enqueueExtensionJobForCaller`, `getJobForCaller` and `cancelJobForCaller` in `src/server/jobs/access.ts`                      |
| `rateLimit.consume`                                            | `record_rate_limit_attempt`, the add-on's buckets stored as `ext:<add-on id>:<bucket>`                                         |
| `audit.record`, `audit.recordForWorkspace`                     | `recordServerAuditEvent`, for the add-on's own actions                                                                         |
| `documentVersions.current`                                     | `src/extensions/documentVersions.ts`                                                                                           |
| `billing.workspaceBilling`, `billing.readForWorkspace`         | `readWorkspaceBillingStatus` in `src/modules/billing/server/workspaceBillingStatus.ts`                                         |
| `services.redaction`                                           | `submitRedactionSuggestions` in `src/modules/documents/server/redactionSuggestions.ts`                                         |
| `billing.createOneTimeCheckout`                                | `createOneTimeCheckoutForAddon` in `src/modules/billing/server/oneTimeCheckout.ts`                                             |

Where a service returns a hook event (room created, link disabled, a link's
viewer rules changed), the host runs the hook after the answer. A document's
rename, move or upload finish is read back through the document service, so
the add-on gets the full document with its version reference. An upload's
conversion runs after the answer, outside the job runner, so
`conversionJobId` is always null. The host's own checks are few: the audit
writer and the billing status need the caller's user to be a member of the
workspace; an audit row may not use Core's own event or resource types (so it
never passes for a Core action) and gets `addon: <id>` in its metadata; and
the rate limiter validates its input. A member that throws answers
`500 SERVER_ERROR`, feature access answers "not allowed", and the rate limiter
refuses: everything fails closed.

`/api/v1/<path>` (`src/app/api/v1/[...path]/route.ts`) is served only when the
linked add-on lists `rest_api` among its features and `REST_API` is not `off`;
otherwise every path and method answers 404 in the API's error shape. `OPTIONS`
answers 204 with an `Allow` header for a path some route serves, and 404
otherwise. Each workspace's access is the add-on's to check on every request,
through `features.access`.

The slot hosts live in `src/extensions/slotHosts.tsx`: add-on tabs on the
settings screen (`?tab=addon-<entry id>`), controls after the app's own on a
data room's screen, in a document's details and on the list of rooms, and
controls above a list of documents, in the rows of both lists and below a
document's redaction button. A control that names a paid
feature sits behind the paid-feature gate. Without an add-on they render
nothing and read nothing. A list reads the entries once and hands them to its
rows, and all uses on a page share one request for the paid features
(`src/hooks/useInstalledPaidFeatures.ts`).

### The panel

An add-on can bring one panel. `ExtensionPanelHost` is mounted once in
`AuthenticatedLayout`, beside the page and outside the part that is built anew
between sections. The code is in `src/extensions/panel/`:

| File                       | What it does                                                                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.tsx`                | what pages use: they say where the person is (`usePublish…Place`) and that files changed, take page requests, and lend the panel a column (`ExtensionPanelDock`) |
| `app.ts`                   | the `app` object every add-on component gets                                                                                                                     |
| `navigation.ts`, `page.ts` | read the address: which place it is, and whether the person came there by hand or through the panel                                                              |
| `PanelFrame.tsx`           | draws the panel into one element and moves that element                                                                                                          |
| `width.tsx`, `focus.ts`    | the width and its handle; the focus in, back, and across a move                                                                                                  |

- **Where it stands.** From 1024 px on beside the page, or in the right column
  of an open document, where it is one of the tabs. Below that it covers the
  screen, and the page behind it is inert. React draws into the same element
  all the time, so the panel keeps its state. Another data room, the library
  or another workspace starts a new component.
- **When it is there.** On lists of files, all pages of a data room, documents
  and the list of data rooms. Every other page closes it. On `/x/` it rests:
  its component is removed, and it comes back with the page before.
- **Place.** The panel gets a place only when the address and the page agree on
  it. Until then the one before stays, but never one of another data room or
  workspace.
- **Reached.** `app.navigate` and `app.openDocument` mark the page they lead to
  as reached through the panel. The answer is kept for each entry of the
  browser's history, in memory, so Back and Forward bring it back.
- **Width.** 440 px at first, 360 to 640, and the page keeps at least 420 px
  while there is room for both. The browser remembers it. While it is dragged,
  document viewers wait, as they do for the sidebar.
- **Narrow pages.** When the panel leaves the page less than 768 px, `main` has
  `data-page-narrow`. The Tailwind variant `page-narrow:` wins over `md:` and
  `lg:`, so lists can show their cards on a wide screen.

Workspace names that would produce the share-link prefix `x` get another
prefix, because `/x/` belongs to add-on screens. A signed-out person who opens
an add-on screen signs in and comes back to it (`src/request-middleware.ts`).

### What the add-on route carries

A host that ships only traced files must be told what `/api/x` reads, because
no import leads to it (`next.config.ts`): the engine's worker, the script that
draws a page, and the parts of `pdfjs-dist` and `@napi-rs/canvas` it opens.
The route has 120 seconds.

The engine's fonts (170 MB) are left out of this route. Reading page text,
listing and checking pictures, and redacting use no font of the package, and
PDF.js draws with the file's own fonts or its own small set. Only conversion
and watermarks draw new text, and they run on other routes. With the fonts the
route would hold about 234 MB, close to the 250 MB that Vercel allows for one
function; without them it holds about 65 MB, so drawing needs no route of its
own.

### Linking and unlinking

Like `engine:local`, these commands never change `package.json` or
`pnpm-lock.yaml`:

```bash
pnpm premium:link                    # build ../doc-kosha-premium and copy its dist/ into .premium/
pnpm premium:link --path <dir>       # another checkout, or a folder of built files
pnpm premium:link --no-build         # copy the checkout's existing dist/ without building
pnpm premium:status                  # "standalone", or the linked id, revision and API version
pnpm premium:unlink                  # delete .premium/; the app is standalone again
```

Restart `pnpm dev`, or rebuild, after linking or unlinking. `premium:link`
refuses a build made for another API version and leaves the current state
as it was. After `premium:unlink`, `git status` is clean.
`tests/fixtures/sample-addon/` is a public example add-on; link it with
`pnpm premium:link --path tests/fixtures/sample-addon/prebuilt`.

### Pairing rule

An app branch pairs with the add-on branch of the same name: app `staging`
with add-on `staging`, app `main` with add-on `main`. Build an add-on against
the app branch it will run with, and link it again after any change to
`packages/extension-api`.

### Add-on database objects

An add-on applies its own migrations after Core's. Its security-definer
functions start their comment with the marker `dockosha-addon:`. Core's
privilege test (`supabase/tests/database/security_definer_execute_privileges.test.sql`)
pins every security-definer function that Core defines and leaves marked
functions out, so it passes on a Core-only and on a paired database without
naming add-on objects. The add-on pins the grants of its own marked
functions in its own tests.

### Paired builds

`pnpm build`, `pnpm build:staging` and `pnpm build:production` first copy
the browser viewer assets into `public/pdfjs/` and `public/wasm/`
(`scripts/sync-pdfjs-assets.mjs`, `scripts/prepare-engine-assets.mjs`), then
run `node scripts/premium.mjs prebuild`, then `next build`. Each command runs
the copy steps itself and does not rely on the `prebuild` hook: pnpm skips a
`pre<name>` hook when the script's own text contains `pre<name>`, and the
add-on step's name, `prebuild`, is in that text. Without any of the
settings below that step only prints that the build is standalone, so a
public clone builds as before. The hosted builds use the same commands, so
running one locally with the same settings reproduces it. If a hosting
project overrides its build command, the override must still run one of
these commands.

| Setting                     | Meaning                                                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `DOCKOSHA_PREMIUM_REQUIRED` | `1`: stop the build unless `.premium/` holds a usable add-on at `DOCKOSHA_PREMIUM_REF`. `0` or unset: allowed. |
| `DOCKOSHA_PREMIUM_REF`      | The add-on branch, tag or commit the build must include.                                                       |
| `DOCKOSHA_PREMIUM_REPO`     | Where to fetch the add-on from: a Git URL, or a local Git checkout path for local testing. Unset: no fetch.    |
| `DOCKOSHA_PREMIUM_TOKEN`    | Read-only token for a private repository over HTTPS. Never printed or written to disk.                         |

The step runs two commands, which also work on their own:

```bash
pnpm premium:fetch    # clone DOCKOSHA_PREMIUM_REPO at DOCKOSHA_PREMIUM_REF, build it, install it into .premium/
pnpm premium:verify   # with DOCKOSHA_PREMIUM_REQUIRED=1, fail unless .premium/ matches
```

- **Fetch** runs only when `DOCKOSHA_PREMIUM_REPO` is set. It clones the ref
  into `tmp/premium-fetch/`, runs `pnpm install --frozen-lockfile` and
  `pnpm run build` there with `DOCKOSHA_APP_DIR` pointing at this checkout,
  and installs the built files into `.premium/` the way `premium:link` does.
  It records the ref and the commit it resolved to, refuses a build whose
  revision is not that commit, and always deletes the clone. The token goes
  to Git through the environment, for the repository's host only.
- **Verify** with `DOCKOSHA_PREMIUM_REQUIRED=1` stops the build, with a
  readable reason and what to do, when `DOCKOSHA_PREMIUM_REF` is unset, no
  add-on is linked, the linked one is unusable, it was built for another
  extension API version, or its revision is not the one `DOCKOSHA_PREMIUM_REF`
  names. A commit id matches the same commit (or one it starts with); a
  branch or tag matches only the commit `premium:fetch` resolved it to.
  `pnpm premium:status` then shows the linked revision.

To reproduce a hosted build locally with a local Git remote as the source:

```bash
DOCKOSHA_PREMIUM_REQUIRED=1 \
DOCKOSHA_PREMIUM_REPO=../doc-kosha-premium \
DOCKOSHA_PREMIUM_REF=staging \
pnpm build:staging
pnpm premium:status   # the revision staging resolved to
pnpm premium:unlink   # back to standalone; package.json and pnpm-lock.yaml are unchanged
```

`build:staging` and `build:production` also read the four settings from
`.env.staging` and `.env.production`, whose values win over the shell's.
`pnpm build` reads them from the shell only, not from `.env.local`.

## Public-link request path

1. A route loads the public resource and renders the viewer shell.
2. The viewer calls the link-resolution API with the link and resource IDs.
3. The server validates the request, applies rate limits, loads gates, and
   checks passwords, email identity, allow/block rules, NDA state, expiry,
   revocation, and workspace access.
4. A successful resolution receives signed, HTTP-only, per-link cookies.
5. Subsequent byte and download requests re-check the signed state, resource
   access, bandwidth, conversion status, and watermark requirements before
   serving storage bytes.

Browser screenshot controls are deterrence only. No browser can prevent an OS
screen capture or a camera photograph.

## Background jobs

Work that must survive a request, such as retrying a conversion, runs as a
background job. The table `background_jobs` holds one row per job: its type,
status, payload, saved progress, who asked (actor), attempts, the time it may
run next, its lease and the last error code. `(type, idempotency_key)` is
unique, so asking twice gives the same job. Row-level security is on with no
policies: only the service role reads or writes it, through the functions in
`supabase/migrations/20261218100300_background_jobs.sql`.

- **Handlers** (`src/server/jobs/`). Each job type has a typed handler that
  runs one step inside a time budget and returns `continue` (progress saved,
  more to do), `done`, `retry` (may work later) or `fail` (will not). Core
  handlers are registered in `coreHandlers.ts`; add-on handlers plug in
  through `resolveHandler` in `runner.ts`.
- **Claims and leases.** A worker claims a due job with
  `for update skip locked`. The claim adds one attempt and sets a new lease
  token and lease end. Saving progress, finishing, retrying and failing all
  check that token, so a worker whose lease was taken over cannot write. A job
  whose worker stopped is claimed again once its lease ends.
- **Retries.** A failed attempt waits 30 seconds, doubling each time up to 30
  minutes, until `max_attempts` (5 by default). Then the job is `dead`. A
  persistent failure is dead at once. A saved step resets the attempt count.
- **The tick.** The existing cron job calls the `lifecycle-email-worker`
  function every minute. The function calls
  `POST /api/internal/jobs/process` with the processor secret
  (`LIFECYCLE_PROCESSOR_SECRET`), next to the lifecycle email call. The route
  answers at once and works for up to 20 seconds of claims after the
  response. Every answer of the function after its secret check carries
  `x-dockosha-jobs-tick`, which names what answered the jobs call:
  - `202`, `200` or `401`: the jobs route itself (tick accepted, switch off,
    secret refused), recognised by its status and JSON body, with no
    redirect on the way;
  - `redirected-<status>`: the address redirected, and the final address
    answered `<status>` (both calls still follow redirects);
  - `unexpected-<status>`: an answer that is not one of the route's, such as
    a 404 page, a proxy error or a protection wall;
  - `error`: the call threw or its answer could not be read;
  - `timeout`: the jobs call, body read included, took more than 10 seconds
    and was aborted (the route answers before it works, so a normal tick
    takes well under a second; the next minute's tick tries again);
  - `no-app-url`: the function secret `NEXT_PUBLIC_APP_URL` is not set, and
    no call is made.

  The lifecycle answer passes through, with no body for `204`, `205` and
  `304`. A lifecycle call that cannot reach the app answers `502`, and any
  other failure while answering gives `500` with the header. The lifecycle
  call has no time limit of its own: its route sets no `maxDuration`, so
  only the platforms bound it. If the app never answers it, the platform
  ends the worker and that answer has no header. A deployed function
  without the header, answering at once, predates the jobs tick and never
  calls the route. Vercel deployments do not deploy this function:
  `supabase functions deploy lifecycle-email-worker` does. In local
  development the cron job makes no call (the local vault holds no
  `project_url` or `lifecycle_processor_secret`), and the dev server ticks
  every 10 seconds itself (not under Playwright, where tests call the route
  with `"wait": true`). `src/instrumentation.ts` starts that timer, and the
  local lifecycle email timer, when the server starts. Never start one while
  a page renders: it would keep that render's memory of database reads.

- **Cancel.** A waiting job is cancelled at once; a running one stops when
  its current step returns, and a cancelled job saves no result (its view
  shows no progress). The runner then claims the job once more for its
  handler's `onCancelled` cleanup and the `job.cancelled` hook. A finished
  job is returned unchanged.
- **Caller access.** `getJobForCaller` and `cancelJobForCaller`
  (`src/server/jobs/access.ts`) check, on every call, that the job belongs to
  the caller's workspace and that the job's handler has an access rule
  (`canAccess`) that allows the caller. A refusal looks like a missing job
  (404). Core jobs without a rule (conversion, room ZIP) are never readable
  this way and keep their own routes. An add-on job's rule is Core's
  requester rule (the caller's user enqueued it and is still a member), then
  the add-on's own `canAccess`. Add-on job types are found through the job
  bridge, so whoever calls these first runs `installJobExtensionBridge()`;
  the host's `jobs` member does.
- **Switch.** `BACKGROUND_JOBS=off` stops all of it: no retries are queued and
  the tick does nothing. Jobs already queued wait until it is on again.
- **Errors.** A job row stores only a short error code. The raw error goes to
  the server log. `src/server/jobs/safeReasons.ts` maps each code to one fixed
  sentence; that sentence is all a reader ever sees.

### Conversion retries

A conversion that fails for a transient reason (`queue_busy`,
`deadline_exceeded`, `worker_boot_failed`, `engine_unavailable`, `trap`)
queues a `document.convert` job pinned to the document's `storage_path`, and
the document stays `pending`, which the screens show as converting. Each retry
runs through the normal, claim-guarded conversion. If the document has a newer
version, was deleted or is already converted, the job finishes without
writing. When the retries run out, the job writes the final code to
`documents.conversion_fallback_reason` and marks the document failed.
Workspace members then see the reason, with "Automatic retries have ended", in
the documents list and the in-app viewer. Link viewers see the usual
failed-preview message. A persistent failure (a damaged file, for example) is
final at once, as before.

### Reading the dead list

A dead job stays in the table until someone removes it; nothing retries it by
itself. Whoever runs the deployment reads the list with the processor secret:

```bash
curl -H "Authorization: Bearer $LIFECYCLE_PROCESSOR_SECRET" \
  "$APP_URL/api/internal/jobs/dead?limit=50&type=document.convert"
```

Each entry has the job id, type, workspace id, attempts, error code, safe
reason, created, last-run and dead times, and the saved progress. It never
includes the payload, an email address or a raw error. `limit` is 1 to 500
(default 100); `type` is optional. For the cause behind a code, search the
server log for the job id. There is no screen for the list yet.

### Time controls on staging

`POST /api/internal/jobs/control` exists only on staging
(`NEXT_PUBLIC_APP_ENV=staging`) and only for a signed-in user whose email or
user id is listed in `STAGING_JOB_OPERATORS`. Everywhere else it answers 404,
and a user not on the list gets 403. Actions:

- `{"action": "run-now", "jobId": "<id>"}` makes a waiting job due now and
  runs it (without `jobId`, it runs whatever is due).
- `{"action": "set-date", "date": "<future ISO time>"}` moves job time
  forward, so back-off and expiry can be tested without waiting;
  `{"action": "set-date", "date": null}` returns to real time. `GET` on the
  same route shows the current job time.
