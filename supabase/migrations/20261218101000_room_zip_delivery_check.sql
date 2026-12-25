-- Background room ZIP: check a ready archive again when it is handed out
-- (Sprint 3, task 16, fix B2).
--
-- Two non-secret keyed digests (HMAC-SHA-256 with the server's cookie secret,
-- base64url), so a ready archive goes only to the viewer it was made for and
-- only while it still matches their access:
--   viewer_email_key:   the verified email the link viewer asked with (or the
--                       absence of one), bound to the link. Never the email.
--   access_fingerprint: the archive's files (document ids and versions, and
--                       which are watermarked), its scope and the link's
--                       required watermark settings, as planned by the job.
-- Both are cleared, with the rest of the record's details, when the archive
-- expires (24 hours after it is ready) or the job fails. No raw IP address
-- and no credential is stored.
-- Additive only: nothing existing is changed.

alter table public.room_zip_jobs
  add column viewer_email_key text
    check (viewer_email_key is null or viewer_email_key ~ '^[A-Za-z0-9_-]{16,128}$'),
  add column access_fingerprint text
    check (access_fingerprint is null or access_fingerprint ~ '^[A-Za-z0-9_-]{16,128}$'),
  add constraint room_zip_jobs_member_has_no_email_key check (
    requester_kind = 'link' or viewer_email_key is null
  );
