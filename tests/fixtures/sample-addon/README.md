# Sample add-on

A public example of a DocKosha add-on, built for extension API version 4. It
uses every kind of extension point with harmless content and holds nothing
paid or private. It is a fixture for checking the add-on seam by hand or in
tests; it is not a test itself.

- `src/` is the source, typed against `@dockosha/extension-api`.
- `prebuilt/` is the same code as plain JavaScript, written by hand, with the
  `dockosha-addon.json` an add-on build writes. Change both together, and
  keep `apiVersion` equal to the app's `EXTENSION_API_VERSION`.

Link it, restart `pnpm dev`, then unlink it:

```bash
pnpm premium:link --path tests/fixtures/sample-addon/prebuilt
pnpm premium:status   # premium: sample revision sample-1, extension API 4
                      # premium: features sample_feature, rest_api
pnpm premium:unlink
```

What each point does while it is linked:

| Point                  | Where                                                     | What you see                                                                              |
| ---------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Routes                 | `GET /api/x/sample/ping`, `GET /api/x/sample/me`          | JSON; `me` answers 401 when signed out                                                    |
| Routes under `/api/v1` | `GET /api/v1/sample/ping` (`prefix: "v1"`)                | JSON with `X-Request-Id` and `X-DocKosha-Api-Version: 1` headers                          |
| Screens                | `/x/sample`, `/x/sample/items/<id>`                       | A page for signed-in members; any other `/x/` path is not found                           |
| Slots                  | `audit-log.actions` on the audit log screen               | A "Sample action" button                                                                  |
| Settings tab           | `settings.tabs`, at `/settings?tab=addon-sample`          | A "Sample add-on" tab with a button that calls `GET /api/v1/sample/ping`                  |
| Server hooks           | `dataRoom.created`, `document.uploadFinished`, `job.dead` | A server log line starting `[extension:sample]`                                           |
| Job handlers           | job type `sample.echo`                                    | Finishes after two steps                                                                  |
| Emails                 | `POST /api/x/sample/email` (JSON body)                    | Email `sample.hello` to the signed-in member's own address (Mailpit locally)              |
| Viewer text            | `GET /api/x/sample/viewer-text/<en, fr, es or de>`        | `sample.greeting` in that language                                                        |
| Billing events         | `checkout.session.completed`                              | A log line: `billing event received` or `billing event ignored`                           |
| Slots since version 3  | `data-rooms.actions`, `documents.list-actions`            | Text on the list of rooms; a button above a list of documents, which reads the list again |
| Audit names            | `POST /api/x/sample/workspaces/<id>/audit` (owner)        | An entry "Checked the sample" for the workspace                                           |
| Hook since version 3   | `workspace.deleted`                                       | A server log line                                                                         |
| Rows, version 4        | `data-rooms.row-actions`, `documents.row-actions`         | A round button in every row, which opens the panel for it                                 |
| Redaction, version 4   | `document.redaction-actions`                              | "Sample review" below "Redact Document", with the app's own review dialog                 |
| Panel, version 4       | beside lists, data rooms and documents                    | "Sample panel": where you are, a note that stays, and the documents you opened it for     |
| Well-known document    | `GET /.well-known/dockosha-sample`                        | JSON for any website                                                                      |

Notes on the version-2 points:

- The manifest lists `rest_api` next to `sample_feature`. The app serves
  `/api/v1` only for an add-on that lists `rest_api`, and only while the
  `REST_API` switch is on; otherwise every `/api/v1` path answers 404 (the
  settings tab then says the API is not served).
- `GET /api/v1/sample/ping` answers anyone, so the seam can be checked
  without an API key. A real API route checks the caller's key and
  `host.features.access(workspaceId, "rest_api")` on every request.
- The billing handler runs after Core's own work for a verified event. It
  handles only checkouts whose metadata names this add-on
  (`dockosha_addon_id: "sample"`); it logs any other event as ignored. It
  only logs, so it is safe to repeat, and it never throws (a throw makes the
  app answer 500 so the provider sends the event again).

Notes on the version-3 points:

- `documents.list-actions` has `hiddenUntilEnabled: "rest_api"`, so its button
  appears only while the REST API is on for the workspace.
- The names in `auditActions` are in both entries: the audit log reads the
  client's, an export the server's.

Notes on the version-4 points:

- Press the round button of two documents in one list, then use their buttons
  in the panel: each opens at page 1 with a mark, and the note stays.
- "Reached by" says `person` for a page you opened and `panel` for one the
  panel opened, also after Back and Forward.
- `/settings?tab=addon-sample-before` is an old address of the settings tab.
