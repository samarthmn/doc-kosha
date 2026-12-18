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

DocYantra is the mandatory direct `0.0.29` dependency for document processing and is open source under AGPL-3.0-or-later.
It provides the validated PDF and Office conversion, merge, watermark, page
count, and redaction operations. Work outside its documented envelope returns a
typed failure and never falls back to a lower-fidelity converter.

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

The registry checks the manifest before using any of it. When `apiVersion`
differs from `EXTENSION_API_VERSION`, or anything else is malformed, it logs
the reason once and the app behaves as if no add-on were linked.

### The seven extension points

| Point        | Where in the app                                                                       | Without an add-on |
| ------------ | -------------------------------------------------------------------------------------- | ----------------- |
| Routes       | `src/app/api/x/[...path]/route.ts` serves `/api/x/<path>`                              | 404               |
| Screens      | `src/app/(authenticated)/x/[...path]/page.tsx` serves `/x/<path>` to signed-in members | not found         |
| Slots        | `<ExtensionSlot id="audit-log.actions" />` inside existing screens                     | renders nothing   |
| Server hooks | `runExtensionHook("dataRoom.created" \| "document.uploadFinished" \| "job.dead", …)`   | does nothing      |
| Job handlers | `getExtensionJobHandler(type)`; the app's own job types come first                     | none              |
| Emails       | `getExtensionEmail(id)`, or the host's `sendEmail`                                     | none              |
| Viewer text  | `viewerMessages` in English, French, Spanish and German                                | empty             |

`src/extensions/server.ts` holds the server side and
`src/extensions/client.tsx` the browser side. A hook that throws or takes
longer than five seconds is logged and Core carries on; a route that throws
answers 500; a slot or screen that fails to render is replaced by nothing or by
an error message. Add-on routes and screens get a host object from the app
(signed-in user, database clients, paid-feature check, email), so an add-on
never imports app code. The host's paid-feature check fails closed.

Workspace names that would produce the share-link prefix `x` get another
prefix, because `/x/` belongs to add-on screens.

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
`tests/fixtures/sample-addon/` is a public example add-on that uses all seven
points; link it with
`pnpm premium:link --path tests/fixtures/sample-addon/prebuilt`.

### Pairing rule

An app branch pairs with the add-on branch of the same name: app `staging`
with add-on `staging`, app `main` with add-on `main`. Build an add-on against
the app branch it will run with, and link it again after any change to
`packages/extension-api`.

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
