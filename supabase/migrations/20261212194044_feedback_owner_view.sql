-- DK-12: feedback reaches the owner.
--
-- Only the public events route (service role) writes feedback. It refuses
-- feedback when the link has it off and limits each viewer per link and
-- hour. The open policy feedback_insert_public_via_link stays, but this
-- restrictive policy is ANDed with it, so a direct insert with the public key
-- (anon) or a signed-in session (authenticated) is refused even for an
-- existing link. The service role is not covered by it and still inserts.
create policy feedback_insert_server_only
  on public.feedback
  as restrictive
  for insert
  to anon, authenticated
  with check (false);

-- The sender's email, kept only when the link collects emails and the viewer
-- verified theirs (the route takes it from the verified email cookie, never
-- from the browser's message). Null for anonymous feedback and older rows.
alter table public.feedback
  add column viewer_email text;

comment on column public.feedback.viewer_email is
  'Verified viewer email, stored only on links that collect emails; null otherwise.';
