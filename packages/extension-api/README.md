# `@dockosha/extension-api`

`@dockosha/extension-api` is the public contract between DocKosha and an
optional add-on. It holds types only, plus `EXTENSION_API_VERSION`, which is
now `4`.

DocKosha builds and runs without an add-on. An add-on gives the app two entry
points, `server` and `client`, and each exports one `manifest`. Through them an
add-on can provide:

1. routes under `/api/x/<path>`, and (version 2) routes with `prefix: "v1"`
   under `/api/v1/<path>`, the public REST API;
2. screens for signed-in members under `/x/<path>`;
3. controls inside existing screens (slots `audit-log.actions` and, since
   version 2, `settings.tabs`, `data-room.actions` and `document.actions`,
   since version 3 `data-rooms.actions` and `documents.list-actions`, and
   since version 4 `data-rooms.row-actions`, `documents.row-actions` and
   `document.redaction-actions`; a slot takes one entry or a list, and
   `hiddenUntilEnabled` leaves an entry out until a feature is on for the
   workspace);
4. server hooks (`dataRoom.created`, `document.uploadFinished`, `job.dead`,
   and since version 2 `document.replaced`, `document.deleted`,
   `document.redacted`, `access.changed`, `link.disabled`, `job.cancelled`,
   `subscription.changed`, and since version 3 `workspace.deleted`, which
   the app repeats until the handler succeeds);
5. background job handlers, looked up by job type, with optional
   `onCancelled` cleanup and `canAccess` checks (version 2);
6. emails, looked up by id;
7. viewer text in English, French, Spanish and German;
8. billing event handlers (version 2), looked up by event type. They run
   after the app's own webhook work; a handler that throws makes the webhook
   answer 500, so the payment provider sends the event again;
9. public documents under `/.well-known/<path>` (`wellKnown`, version 3);
10. names for the add-on's own audit entries (`auditActions`, version 3);
11. one panel beside the app's pages (`panel`, version 4).

## In the browser

Version 4 gives every slot entry, every screen and the panel an `app` object
beside their own props. It stays the same object all the time.

| Member                                                            | What it does                                                                                          |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `app.navigate(path, { replace })`                                 | opens a page of the app without loading it anew                                                       |
| `app.openDocument({ documentId, dataRoomId, pageNumber, marks })` | opens a document at a page; `marks` is a promise of areas to mark, so the page does not wait for them |
| `app.openPanel(request)` and `app.closePanel()`                   | open and close the add-on's panel; `request` is any JSON object                                       |

**The panel.** The client manifest can name one `panel`: `id`, `label`,
`icon`, `hiddenUntilEnabled` and `component`. The app gives it a place at the
right side of the page (`dock: "side"`), in the right column of a document as
one of its tabs (`"document"`), or over the whole screen on small ones
(`"cover"`). The component keeps its state while the person moves inside
one data room or inside the library; another room starts a new one. It gets:

- `place`: the open data room, folder and document with their names, and
  `reached`, which says whether the person came by hand (`person`) or through
  `app` (`panel`). `place` is null where no files are open;
- `filesChanged`: a number that grows when files changed;
- `request`: what the last `openPanel` asked for, until the person goes to
  another place by hand;
- `workspaceId`, `dock` and `app`.

The names and rights are those the page knows. Check them again on the server
before you show anything of a file.

**Rows.** `data-rooms.row-actions` and `documents.row-actions` stand in every
row of a list, so ask the server nothing from there. The context has the
row's `item` (`kind`, `id` and `name`).

**Redaction.** `document.redaction-actions` stands below "Redact Document".
Its context lends the app's own `RedactionReviewDialog`. The add-on gives it a
title, an introduction and one `view`: `start` or `working` with its own
content, or `review` with the `requestKey` of the suggestions. Reviewing,
applying and all safety questions stay with the app.

**Entries.** `hiddenUntilAllowed` leaves an entry out until a feature is
installed, switched on and in the workspace's plan. A settings tab can have an
`icon`, and `aliases`: old ids that lead to it.

## The host

Routes, hooks and jobs get a host object from the app, so an add-on never
imports app code. Version 1 lends a logger, text helpers, database clients,
a paid-feature check, email and viewer text. Version 2 adds:

- `features.access(workspaceId, feature)`, which answers `eligible`,
  `installed`, `enabled` and `allowed`, failing closed;
- `services`: Core's `rooms`, `folders`, `documents`, `links`, `linkAccess`,
  `analytics`, `text`, `pageImages`, `inventory` and `redaction` services;
- `jobs` (`enqueue`, `get`, `cancel`), `rateLimit.consume`, `audit.record`
  and `billing` (`workspaceBilling`, `createOneTimeCheckout`).

Version 3 adds:

- `services.rights.check`: whether a member has a right now;
- `services.documents.listScope`: the files of a document, folder, room or
  the library, up to 500 a page; and `services.documents.organize`: a new name
  and a new place for one file, both or none;
- `services.text`: `findPhrases`, and `versionRef`, `maxBytes`, `nextPage` and
  `retry` for `pageText`; `services.pagePicture.read`: one page as a JPEG;
- `services.analytics.visits`: who read which pages on which day;
- `source` and `uncheckedPages` for redaction suggestions;
- `documentVersions.current`, `audit.recordForWorkspace` and
  `billing.readForWorkspace`, for work no member asked for: they take no
  caller, and none of them gives access to a file;
- the billing period (`periodStartedAt`, `periodEndsAt`, `periodState`),
  `standing`, `firstPaymentDue`, `monthlyPriceCents` and `canPurchase`.

`features.access` answers for one workspace. `enabled` is the server switch,
which is the same for every workspace; `eligible` follows its plan.

Every service takes a `ServiceCaller`, `{ workspaceId, userId, actor }`:
`userId` is the member whose current rights apply, and `actor` is what the
audit log records (`member`, or a `key` or `agent` reference with its display
name, never a credential). The app checks that member's rights again on every
call, so an add-on can narrow access but never widen it. Changes that make a link easier
to open also need `capabilities.canWeakenGates`. Every service answers
`{ ok: true, ... }` or `{ ok: false, status, code, message }` and never
throws for an expected refusal.

Routes with `prefix: "v1"` are served under `/api/v1/` only when the add-on
lists `rest_api` in its `features` and the app's `REST_API` switch is on;
otherwise `/api/v1/*` answers 404. A route under `/api/x/` has 120 seconds.
It can read documents and draw pages; it is built without the engine's fonts,
so finish uploads and convert files in a `v1` route.

## Compatibility

The app ignores an add-on whose `apiVersion` differs from
`EXTENSION_API_VERSION`, and runs as if none were linked, so an add-on built
for an earlier version must be rebuilt against this package. A malformed version-1
point also makes the app ignore the add-on. A malformed entry of a later
version's point is dropped and logged, and the rest of the add-on loads. See
[Architecture](../../docs/architecture.md#optional-add-on) for how an add-on is
linked and how the app finds it. `tests/fixtures/sample-addon/` is a public
example add-on.

This package is covered by the root
[AGPL-3.0-or-later license](../../LICENSE). Enterprise licensing is available
only through a separate signed agreement.
