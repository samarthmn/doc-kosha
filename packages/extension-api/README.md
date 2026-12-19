# `@dockosha/extension-api`

`@dockosha/extension-api` is the public contract between DocKosha and an
optional add-on. It holds types only, plus `EXTENSION_API_VERSION`.

DocKosha builds and runs without an add-on. An add-on gives the app two entry
points, `server` and `client`, and each exports one `manifest`. Through them an
add-on can provide:

1. routes under `/api/x/<path>`;
2. screens for signed-in members under `/x/<path>`;
3. controls inside existing screens (slots, first id `audit-log.actions`);
4. server hooks (`dataRoom.created`, `document.uploadFinished`, `job.dead`);
5. background job handlers, looked up by job type;
6. emails, looked up by id;
7. viewer text in English, French, Spanish and German.

The app ignores an add-on whose `apiVersion` differs from
`EXTENSION_API_VERSION`, and runs as if none were linked. See
[Architecture](../../docs/architecture.md#optional-add-on) for how an add-on is
linked and how the app finds it. `tests/fixtures/sample-addon/` is a public
example that uses all seven points.

This package is covered by the root
[AGPL-3.0-or-later license](../../LICENSE). Enterprise licensing is available
only through a separate signed agreement.
