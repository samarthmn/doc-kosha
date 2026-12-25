# `@dockosha/extension-api`

`@dockosha/extension-api` is the public contract between DocKosha and an
optional add-on. It holds types only, plus `EXTENSION_API_VERSION`, which is
now `2`.

DocKosha builds and runs without an add-on. An add-on gives the app two entry
points, `server` and `client`, and each exports one `manifest`. Through them an
add-on can provide:

1. routes under `/api/x/<path>`, and (version 2) routes with `prefix: "v1"`
   under `/api/v1/<path>`, the public REST API;
2. screens for signed-in members under `/x/<path>`;
3. controls inside existing screens (slots `audit-log.actions` and, since
   version 2, `settings.tabs`, `data-room.actions` and `document.actions`; a
   slot takes one entry or a list);
4. server hooks (`dataRoom.created`, `document.uploadFinished`, `job.dead`,
   and since version 2 `document.replaced`, `document.deleted`,
   `document.redacted`, `access.changed`, `link.disabled`, `job.cancelled`,
   `subscription.changed`);
5. background job handlers, looked up by job type, with optional
   `onCancelled` cleanup and `canAccess` checks (version 2);
6. emails, looked up by id;
7. viewer text in English, French, Spanish and German;
8. billing event handlers (version 2), looked up by event type. They run
   after the app's own webhook work; a handler that throws makes the webhook
   answer 500, so the payment provider sends the event again.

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

Every service takes a `ServiceCaller`, `{ workspaceId, userId, actor }`:
`userId` is the member whose current rights apply, and `actor` is what the
audit log records (`member`, or a `key` or `agent` reference, never a
credential). The app checks that member's rights again on every call, so an
add-on can narrow access but never widen it. Changes that make a link easier
to open also need `capabilities.canWeakenGates`. Every service answers
`{ ok: true, ... }` or `{ ok: false, status, code, message }` and never
throws for an expected refusal.

Routes with `prefix: "v1"` are served under `/api/v1/` only when the add-on
lists `rest_api` in its `features` and the app's `REST_API` switch is on;
otherwise `/api/v1/*` answers 404. `services.redaction.submitSuggestions`
and `billing.createOneTimeCheckout` answer `503 SERVICE_UNAVAILABLE` until
the app wires them.

## Compatibility

The app ignores an add-on whose `apiVersion` differs from
`EXTENSION_API_VERSION`, and runs as if none were linked, so an add-on built
for version 1 must be rebuilt against this package. A malformed version-1
point also makes the app ignore the add-on. A malformed version-2 entry is
dropped and logged, and the rest of the add-on loads. See
[Architecture](../../docs/architecture.md#optional-add-on) for how an add-on is
linked and how the app finds it. `tests/fixtures/sample-addon/` is a public
example add-on.

This package is covered by the root
[AGPL-3.0-or-later license](../../LICENSE). Enterprise licensing is available
only through a separate signed agreement.
