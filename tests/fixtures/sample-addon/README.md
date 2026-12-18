# Sample add-on

A public example of a DocKosha add-on. It uses all seven extension points with
harmless content and holds nothing paid or private. It is a fixture for
checking the add-on seam by hand or in tests; it is not a test itself.

- `src/` is the source, typed against `@dockosha/extension-api`.
- `prebuilt/` is the same code as plain JavaScript, written by hand, with the
  `dockosha-addon.json` an add-on build writes. Change both together.

Link it, restart `pnpm dev`, then unlink it:

```bash
pnpm premium:link --path tests/fixtures/sample-addon/prebuilt
pnpm premium:status   # premium: sample revision sample-1, extension API 1
pnpm premium:unlink
```

What each point does while it is linked:

| Point        | Where                                                     | What you see                                                                 |
| ------------ | --------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Routes       | `GET /api/x/sample/ping`, `GET /api/x/sample/me`          | JSON; `me` answers 401 when signed out                                       |
| Screens      | `/x/sample`, `/x/sample/items/<id>`                       | A page for signed-in members; any other `/x/` path is not found              |
| Slots        | `audit-log.actions` on the audit log screen               | A "Sample action" button                                                     |
| Server hooks | `dataRoom.created`, `document.uploadFinished`, `job.dead` | A server log line starting `[extension:sample]`                              |
| Job handlers | job type `sample.echo`                                    | Finishes after two steps                                                     |
| Emails       | `POST /api/x/sample/email` (JSON body)                    | Email `sample.hello` to the signed-in member's own address (Mailpit locally) |
| Viewer text  | `GET /api/x/sample/viewer-text/<en, fr, es or de>`        | `sample.greeting` in that language                                           |
