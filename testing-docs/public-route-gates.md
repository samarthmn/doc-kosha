# Public route gates

This table lists the checks ("gates") that every public viewer route runs
before it returns a file, a URL, a page or a list. Task 15 tests every row.

The shared decision lives in
`src/modules/public-links/server/accessDecision.ts`. Each route under
`src/app/api/public/links/` and `src/app/api/public/events/` has:

- `route.ts`: picks the gate stage with `usesSharedPublicLinkAccessDecision()`
  (`src/lib/featureSwitches.ts`, environment variable
  `PUBLIC_LINK_ACCESS_DECISION`, default `shared`).
- `legacy.ts`: the route's checks from before Sprint 3, unchanged, plus the
  room-status gate where it was missing. Used when the switch is `legacy`.
- `handler.ts`: request parsing and the serve code, unchanged, used by both
  paths.

Both paths run the same gates in the same order and give the same answers,
except where "Differences between the paths" says otherwise. Test every row
under both switch values.

## Gate order per operation

Gates run top to bottom. The first gate that refuses gives the answer.
Names match `PUBLIC_LINK_GATE_ORDER` in `accessDecision.ts`.

"Document belongs to the link" (`document_in_room`,
`documentBelongsToLink`): the document is in the link's workspace and, when
the link names a room, in that room. On a document link `resolve` leaves this
to the `resolve_public_link` RPC, and `nda.sign` checks it in its resource
step. A room's lists hold the files of the link's workspace only.

| Route                                                 | Operation                                                                                                    | Gates, in order                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/public/links/resolve` (document link)      | `resolve`                                                                                                    | link, language, entitlement, host, email verification + allow list, password before NDA (link with both), NDA, password, bandwidth. Document belongs to the link, revocation, expiry and open-once are judged by the `resolve_public_link` RPC after the gates.                                             |
| `POST /api/public/links/resolve` (room link)          | `resolve`                                                                                                    | link, language, entitlement, link-room match, availability (revoked, expired), host, password, email verification + allow/block lists, room permissions, NDA, bandwidth, room status.                                                                                                                       |
| `POST /api/public/links/resolve` (document in a room) | `resolve`                                                                                                    | link, language, entitlement, host, password (document or room cookie), availability (a spent open-once link is accepted only with this viewer's room cookie), document in room, room status, email verification + allow/block lists, room permissions (nested folders), NDA, bandwidth.                     |
| `GET`/`HEAD /api/public/links/file`                   | `file`                                                                                                       | link, availability, entitlement, access cookie, email verification + lists, NDA, room status, document lookup, bandwidth, document belongs to the link, room permissions (nested folders). Required watermarks are applied while serving.                                                                   |
| `POST /api/public/links/signed-url`                   | `signed-url`                                                                                                 | link, availability, entitlement, downloads allowed, access cookie, email verification + lists, NDA, room status, document lookup, watermark requirement, document belongs to the link, room permissions.                                                                                                    |
| `POST /api/public/links/download`                     | `download`                                                                                                   | link, availability, entitlement, downloads allowed, access cookie, email verification + lists, NDA, room status, document lookup, document belongs to the link, room permissions. Required watermarks are applied while serving.                                                                            |
| `POST /api/public/links/download-merged`              | `download-merged`                                                                                            | link, availability, entitlement, downloads allowed, access cookie, email verification + lists, NDA, room status, room file list + room permissions per file.                                                                                                                                                |
| `POST /api/public/links/download-zip`                 | `download-zip`                                                                                               | link, availability, entitlement, downloads allowed, access cookie, email verification + lists, NDA, room status, room folder and file lists + room permissions per file.                                                                                                                                    |
| `POST /api/public/links/watermark`                    | `watermark`                                                                                                  | access cookie present, link, access cookie valid, link found, availability, entitlement, room status, watermark requirement, document belongs to the link, room permissions (room links).                                                                                                                   |
| `POST /api/public/links/otp`                          | `otp`                                                                                                        | link, language, entitlement, availability (revoked, expired), allow/block lists.                                                                                                                                                                                                                            |
| `POST /api/public/links/nda/status`                   | `nda.status`                                                                                                 | link, language, entitlement, email cookie, block list + room permissions (room links).                                                                                                                                                                                                                      |
| `POST /api/public/links/nda/sign`                     | `nda.sign`                                                                                                   | link, language, entitlement, availability (revoked, expired), host, password (room links), email cookie, allow list (+ block list on room links), password (document links with an NDA and a password), NDA template, room permissions (room links), resource (document or room, workspace, disabled room). |
| `POST /api/public/events` (document)                  | `events`                                                                                                     | link, availability, document lookup, document belongs to the link, entitlement, access cookie, email verification + allow list, NDA (when an email is verified), room status (room links).                                                                                                                  |
| `POST /api/public/events` (room)                      | `events`                                                                                                     | link, availability, room lookup, entitlement, access cookie, email verification + allow list, room status.                                                                                                                                                                                                  |
| Public comment routes                                 | `comments.list`, `comments.read`, `comments.create`, `comments.reply`, `comments.resolve`, `comments.delete` | link, availability, entitlement, comments option, access cookie, allow list, email verification, NDA signature with a ready PDF, room status, document belongs to the link. Variant (a).                                                                                                                    |
| `POST /api/public/links/room-zip/request`             | `room-zip.request`                                                                                           | link, availability, entitlement, downloads allowed, access cookie, email verification + lists, NDA, room status, room permissions (applied per file by the job). Then: background jobs on, no IP in the required watermark, bandwidth, the two ceilings.                                                    |
| `room.zip` job, every step                            | `room-zip.request`                                                                                           | Same gates, on the viewer's stored link, email and password stamp; then per file: still in the room, same version, room permissions (nested folders), no IP in the required watermark. Any refusal fails the whole job.                                                                                     |
| `POST /api/public/links/room-zip/status`              | `room-zip.status`                                                                                            | Same as `room-zip.request`, then the requester (only the browser that asked, with the same verified email, sees the job).                                                                                                                                                                                   |
| `POST /api/public/links/room-zip/file`                | `room-zip.file`                                                                                              | Same as `room-zip.request`, then no IP in the required watermark, the requester (browser and verified email), archive ready and not expired, the archive still matches the viewer's current access (409 `ROOM_ZIP_OUT_OF_DATE` otherwise), bandwidth.                                                       |
| `POST /api/public/links/clear-session`                | none                                                                                                         | Exempt: see below.                                                                                                                                                                                                                                                                                          |

## Gate table

"Yes" means the gate runs on that operation. "Via cookie" means the access
cookie carries the result: `resolve` issues it only after the password (and,
on a document link, the NDA) step, and it stops working when the link's
password changes. A document link with both an NDA and a password asks, in
order, for the email code, the password and the NDA signature
(`NDA_PASSWORD_ORDER`, default `password_first`; `nda_first` restores the
older order, NDA before password, on both access paths). "Exempt" rows have a reason under "Exemptions".

Column meanings:

- **Password**: the password step, or an access cookie bound to the current
  password hash.
- **Email**: a verified email where the link requires one.
- **OTP**: the verified-email cookie's own expiry is checked by the route.
- **NDA**: a signature with a ready PDF where the link has an NDA.
- **Lists**: allow list and block list.
- **Expiry / Revocation**: the link's `expires_at` / `revoked_at`.
- **Open-once**: a spent open-once link opens no new session.
- **Room status**: the room exists and is not disabled.
- **Permissions**: per-viewer room permissions, nested folders included.
- **Download rules**: the link's "Allow downloads" switch.
- **Watermark**: the required watermark is enforced.

| Operation               | Password                                       | Email        | OTP              | NDA            | Lists                   | Expiry    | Revocation | Open-once  | Room status      | Permissions             | Download rules | Watermark          |
| ----------------------- | ---------------------------------------------- | ------------ | ---------------- | -------------- | ----------------------- | --------- | ---------- | ---------- | ---------------- | ----------------------- | -------------- | ------------------ |
| `resolve` document      | Yes                                            | Yes          | No               | Yes            | Allow list              | Yes (RPC) | Yes (RPC)  | Yes        | Exempt (no room) | Exempt (no room)        | n/a            | n/a                |
| `resolve` room          | Yes                                            | Yes          | No               | Yes            | Yes                     | Yes       | Yes        | Yes        | Yes              | Yes (listing filtered)  | n/a            | n/a                |
| `resolve` room document | Yes                                            | Yes          | No               | Yes            | Yes                     | Yes       | Yes        | Yes        | Yes              | Yes                     | n/a            | n/a                |
| `file`                  | Via cookie                                     | Yes          | Yes              | Yes            | Yes                     | Yes       | Yes        | Via cookie | Yes              | Yes                     | n/a (viewing)  | Yes (applied)      |
| `signed-url`            | Via cookie                                     | Yes          | No               | Yes            | Yes                     | Yes       | Yes        | Via cookie | Yes              | Yes                     | Yes            | Yes (refused, 403) |
| `download`              | Via cookie                                     | Yes          | Yes              | Yes            | Yes                     | Yes       | Yes        | Via cookie | Yes              | Yes                     | Yes            | Yes (applied)      |
| `download-merged`       | Via cookie                                     | Yes          | Yes              | Yes            | Yes                     | Yes       | Yes        | Via cookie | Yes              | Yes (per file)          | Yes            | Yes (applied)      |
| `download-zip`          | Via cookie                                     | Yes          | Yes              | Yes            | Yes                     | Yes       | Yes        | Via cookie | Yes              | Yes (per file)          | Yes            | Yes (applied)      |
| `watermark`             | Via cookie                                     | Exempt       | Yes (room rules) | Exempt         | Block list (room rules) | Yes       | Yes        | Via cookie | Yes              | Yes                     | n/a            | Yes                |
| `otp`                   | Exempt                                         | Exempt       | Exempt           | Exempt         | Yes                     | Yes       | Yes        | Via cookie | Exempt           | Exempt                  | n/a            | n/a                |
| `nda.status`            | Exempt                                         | Yes (cookie) | No               | n/a            | Block list (room rules) | Exempt    | Exempt     | Exempt     | Exempt           | Yes (any rule)          | n/a            | n/a                |
| `nda.sign`              | Room links; document links with NDA + password | Yes (cookie) | No               | n/a            | Yes                     | Yes       | Yes        | Yes        | Yes (already)    | Yes (any rule)          | n/a            | n/a                |
| `events`                | Via cookie                                     | Yes          | No               | Yes (document) | Allow list              | Yes       | Yes        | Via cookie | Yes              | Exempt                  | n/a            | n/a                |
| `comments.*`            | Via cookie                                     | Yes          | No               | Yes            | Yes                     | Yes       | Yes        | Via cookie | Yes              | Exempt (document links) | n/a            | n/a                |
| `room-zip.*` (task 16)  | Via cookie                                     | Yes          | Yes              | Yes            | Yes                     | Yes       | Yes        | Via cookie | Yes              | Yes (per file)          | Yes            | Yes (applied)      |
| `clear-session`         | Exempt                                         | Exempt       | Exempt           | Exempt         | Exempt                  | Exempt    | Exempt     | Exempt     | Exempt           | Exempt                  | Exempt         | Exempt             |

## Exemptions

- **`otp`: no password, email, NDA or room-status gate.** The viewer asks for
  a code before they are verified, and the answer holds no content: only
  "sent" or the email cookie. The allow and block lists still refuse a barred
  address (403 `EMAIL_NOT_ALLOWED`). Since round 5 a revoked or expired link
  sends no code and checks none (410 `REVOKED` / 410 `EXPIRED`), on both
  paths. A browser that already spent an open-once room link (its room
  access cookie) still gets a code, because the room-document step lets it
  back in. A spent open-once document link gets none.
  `OTP_LINK_AVAILABILITY=allow` restores the previous behaviour.
- **`nda.status`: no expiry, revocation or room-status gate.** It reports the
  viewer's own signature state and returns no content.
- **`nda.sign`: no password on an NDA-only document link.** It runs the
  checks `resolve` runs before its NDA step, in that order and with its
  answers, plus the link's revocation and expiry (410 `REVOKED` / 410
  `EXPIRED`), before it stores a signature or sends the signed PDF. A room
  link's password comes first, and so does the password of a document link
  with both an NDA and a password (unless `NDA_PASSWORD_ORDER=nda_first`), so
  signing there needs the access cookie or the password: a missing one is
  refused (401 `PASSWORD_REQUIRED`), a wrong one too (401 `BAD_PASSWORD`),
  and nothing is stored or emailed. A document link with only an NDA never
  asks for a password. It refuses a disabled room (410 `ROOM_DISABLED`,
  error "Data room disabled"). On a room link it reads the room rules once,
  for both the allow-list and the room-rules step; if that read fails it
  refuses (403 `ALC_NOT_ALLOWED`), on both paths, before anything is stored
  or sent.
- **`watermark`: no email or NDA step.** It returns only the watermark
  settings for the viewer's own session (`{ apply: false }` when there is
  nothing to draw). On a room link with room permissions it checks the email
  cookie, its expiry and the block list.
- **`resolve` on a document link: no room status or room permissions.** A
  document link does not belong to a room.
- **`events` and `comments.*`: no room permissions.** Events record what the
  viewer already opened. Comments work on document links only.
- **`room-zip.*`: one path only.** The background ZIP is new in Sprint 3, so
  it has no `legacy.ts`: its routes and its job steps always use the shared
  decision, under both switch values. A link whose required watermark
  includes the viewer's IP address gets no background ZIP (409
  `ROOM_ZIP_IP_WATERMARK`), because a job runs later and DocKosha never
  stores IP addresses. Its direct downloads are unchanged.
- **`room-zip.file`: a ready archive is checked again.** The decision runs on
  the request's own cookies. The archive goes only to the viewer it was made
  for: the same browser (requester cookie) and the same verified email (a
  keyed digest of it, kept with the job until the archive expires). Another
  viewer, even in the same browser, gets 404 `ROOM_ZIP_NOT_FOUND`; when they
  ask for a ZIP themselves, the browser's job starts again for them (409
  `ROOM_ZIP_NOT_READY` while the other one is still being prepared). Then the
  files the viewer may take now (ids and versions, watermarked or not), the
  scope and the required watermark settings must give the same keyed digest
  the job stored when it listed the files. Lost folder access, a new or
  removed file, or a watermark that became required answers 409
  `ROOM_ZIP_OUT_OF_DATE`; asking again deletes that archive and prepares a
  new one. Members get the same check, with their room access re-checked
  (403 when it is gone).
- **Rooms over 20,000 files.** `resolve` on a room link, the member's room
  page and the direct ZIPs load room lists of up to 100,000 rows
  (`ROOM_LIST_MAX_ROWS`), so such a room opens. A direct ZIP over the
  background ZIP's 20,000-file ceiling answers 413 `ZIP_TOO_LARGE` with
  `backgroundZip: "too_many_files"` and `maxFiles`, and the background
  request answers 413 `ROOM_ZIP_TOO_MANY_FILES`; both say "too many files".
  Past 100,000 rows the room page and the link's direct ZIP still fail (500
  `LIST_INCOMPLETE`); the member's direct ZIP and the background request
  answer "too many files".
- **`clear-session`: no gates.** It only clears this link's cookies.

## Nested room documents

For an operation on one document through a room link (`resolve` room
document, `file`, `signed-url`, `download`, `watermark`):

1. The document exists and its `data_room_id` is the link's room. Otherwise
   each route's current answer (for example 403 "Document not part of data
   room", or 404 "Document not found" on `resolve`).
2. The room is enabled (room-status gate).
3. Without per-viewer room permissions, the document is allowed at any folder
   depth.
4. With them, the document is allowed by a rule on the document or on any
   ancestor folder. Ancestors are judged on the room's whole folder tree,
   loaded in pages (`isDocumentAllowedForRoomLink`).
5. If the rules cannot be loaded, the shared path answers 503
   `ACCESS_EVALUATION_UNAVAILABLE`. If the folder tree cannot be loaded, the
   answer is the paged-list failure (503 "This room's files couldn't load.",
   or 500 past 20,000 rows). Never "allowed".

`download-merged`, `download-zip` and the background ZIP apply the same rule
to every file and leave out the files that are not allowed. The background
ZIP judges again in every step; a file that is no longer allowed fails the
whole job (`access_revoked`), so no archive is ever partial.

## Room-status answers

| Case                      | Answer                                                                                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Room disabled             | 410 `{ "error": "Link unavailable", "code": "ROOM_DISABLED" }` (`resolve` adds `public_language`; `events` and comments use their `{ error, code }` shape with the same values) |
| Room missing              | 404 `{ "error": "Data room not found", "code": "NOT_FOUND" }` (`events`: `DATA_ROOM_NOT_FOUND`)                                                                                 |
| `nda.sign`, room disabled | 410 `{ "error": "Data room disabled", "code": "ROOM_DISABLED" }` (unchanged)                                                                                                    |

## Differences between the paths

The legacy path keeps each route's answers from before Sprint 3. The shared
path differs only here:

- When the room permissions cannot be loaded, `file`, `signed-url`,
  `download`, `download-merged`, `download-zip`, `watermark` and `resolve` on
  a room document answer 503 `ACCESS_EVALUATION_UNAVAILABLE` (the legacy path
  answers 403 `ALC_NOT_ALLOWED`, as before; `file` already answered 503). The
  room listing (`resolve` on a room link), `nda.status` and `nda.sign` keep
  403 on both paths.
- `download-zip`, missing room: the shared path adds `"code": "NOT_FOUND"` to
  the 404 body.
- `resolve`: when the NDA step refuses, the shared decision also reports
  whether every other required check passed (`nda.otherChecksPass` on the
  denial). When the email is verified and every other check passes
  (`nda.coveredNameAllowed`), the 403 body also carries `covered_name`: the
  document's title, or the room's name when the request names a room (the
  name the signed PDF prints). The legacy path never sends `covered_name`;
  otherwise the body is the same on both paths (task 18).

## Comment routes (variant (a))

The six comment operations get the email and NDA gates on both paths
(task 14). The comment routes under `src/app/api/public/comments/` have no
`legacy.ts`: `ensureCommentsAccess` in `src/modules/comments/server/access.ts`
picks the path with `usesSharedPublicLinkAccessDecision()`, and
`src/modules/comments/server/legacyAccess.ts` holds the legacy gates. The
gates run on the link's own document before any thread or comment is looked
up, so `comments.read`, `comments.reply`, `comments.resolve` and
`comments.delete` answer a gate refusal even for an unknown id. A private
thread of another party (or a team-only one) answers like an unknown id: 404
`THREAD_NOT_FOUND` (`comments.delete`: 404 `MESSAGE_NOT_FOUND`).

| Case                                            | Answer                                                           |
| ----------------------------------------------- | ---------------------------------------------------------------- |
| Link requires a verified email, viewer has none | 401 `EMAIL_VERIFICATION_REQUIRED`, "Email verification required" |
| NDA link, no signature                          | 403 `NDA_SIGNATURE_REQUIRED`, "NDA signature required"           |
| NDA link, signature recorded, PDF not ready     | 403 `NDA_PDF_PENDING`, "Signed NDA is being prepared"            |
| Room disabled                                   | 410 `ROOM_DISABLED`, "Link unavailable"                          |
