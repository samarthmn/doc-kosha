# DocKosha capability matrix

Open-source core with optional paid add-ons.

DocKosha’s core is open source. You can inspect the code, contribute and
self-host it. Optional paid add-ons provide advanced capabilities for teams
that need them.

The core is this repository. It is licensed under the **GNU Affero General
Public License, version 3 (AGPL-3.0-or-later)**, and it builds and runs on its
own, without any add-on. Enterprise licensing is available only through a
separate signed agreement; see [Commercial Licensing](https://github.com/samarthmn/doc-kosha/blob/HEAD/COMMERCIAL-LICENSING.md).
DocKosha Cloud is the supported managed product. Self-hosting is available at
your own risk without official support. DocYantra, the mandatory direct `0.0.31`
dependency, is open source under AGPL-3.0-or-later and installs from npmjs.com.

## Core capabilities

These capabilities are ordinary application modules in this repository. They
work with or without an add-on:

- Password, email-OTP, expiry, revocation, open-once, allowlist, and blocklist
  link gates
- Data rooms with room, folder, and document access lists
- NDA gates, comments, viewer feedback, and Q&A
- Private comments per document link: each verified viewer sees only their own
  conversation with the team
- Static and dynamic server-side watermarking and download controls
- Data room and folder ZIP downloads, including one background ZIP for a large
  room
- Redaction workflows
- The owner-only audit log for the workspace, a document or a data room: viewing,
  paging, and filters by time, action, and actor
- Viewer analytics, including page views, time, downloads, country aggregates,
  and exports where the product exposes them
- Document version history and owner-configured retention from 1 to 20 prior
  versions
- User groups, group-based access, custom domains, and branding controls
- Background jobs that retry a failed document conversion automatically

Cloud plans set hosted capacity, such as storage, bandwidth, and workspace
members.

## Paid add-on capabilities

Paid capabilities are not part of this repository. The app reaches an add-on
only through its public extension points (see
[Architecture](./architecture.md#optional-add-on)).

| Capability           | What it does                                                                                                                                                                        | Who can use it                                     | Plans                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------ |
| Audit log export     | Downloads the audit entries that match the current filters, across every page                                                                                                       | Workspace owner only                               | Essential, Plus and Max, including the Essential free trial              |
| REST API             | Lets your own tools read and manage the workspace with an API key                                                                                                                   | Workspace owner creates the keys                   | Essential, Plus and Max with an active, paid subscription; not in trials |
| DocKosha AI          | Reads documents, answers questions, searches, summarizes, plans data rooms, organizes files and folders, explains visits and suggests redactions, beside the files. Uses AI credits | Members, once the workspace owner has turned it on | Essential, Plus and Max with an active, paid subscription; not in trials |
| Connected assistants | Lets an assistant such as ChatGPT, Claude or Codex work with chosen data rooms. A person chooses the data rooms and rights, and changes then happen without asking again            | Any member                                         | Essential, Plus and Max with an active, paid subscription; not in trials |

Viewing, paging, and filtering the audit log stay in the core on every plan,
Free included. Of the audit log, only the export is paid.

A build without the add-on shows none of these, and its pricing and plan pages
list no paid capability. Self-hosted installations get the open-source
core.

## Document-processing capability

Every DocKosha build uses the mandatory open-source DocYantra dependency:

| Operation           | DocYantra status                                     |
| ------------------- | ---------------------------------------------------- |
| `merge`             | Supported within the validated PDF envelope          |
| `watermark`         | Supported for server-side PDF watermark burn-in      |
| `csv`               | Supported within the validated CSV-to-PDF envelope   |
| `page_count`        | Supported for PDFs                                   |
| `probe`             | Supported as an in-process health probe              |
| `markdown`          | Supported within the validated Markdown envelope     |
| `office_conversion` | Supported for the documented DOCX/PPTX/XLSX envelope |
| `redaction`         | Supported with fail-closed content removal           |

DocYantra's package and capability validation fail closed. There is no provider
selection variable or fallback provider.

Every provider must enforce its validated size, format, and fidelity envelope.
Unsupported work returns a typed failure. Conversion failures serve the
original upload rather than a partial rendering.
