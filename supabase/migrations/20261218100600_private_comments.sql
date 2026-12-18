-- Sprint 3, task 14: private comments per link.
-- links.comments_visibility is the owner's option: 'shared' (default, as
-- before: everyone who opens the link reads every comment) or 'private'
-- (each outside party sees only its own conversation and the team's replies
-- in it).
-- comment_threads.visibility is the mode a thread was created in. It never
-- follows later changes of the link's option, so switching a link back to
-- 'shared' publishes no earlier private thread.
-- comment_threads.party_key names the outside party of a private thread: a
-- keyed hash of the link id and the viewer's verified email, computed by the
-- app (src/modules/comments/server/party.ts). It is never the raw email and
-- never an IP. A private thread started by the team has no party and stays
-- team-only. Shared threads have no party.
-- Additive only: three new columns with defaults, two checks on those
-- columns, one index. Existing rows read as 'shared', which is what they are.
-- resolve_public_link is not replaced; the comment routes read
-- links.comments_visibility themselves.

alter table public.links
  add column if not exists comments_visibility text not null default 'shared'
    constraint links_comments_visibility_check
    check (comments_visibility in ('shared', 'private'));

comment on column public.links.comments_visibility is
  'Comment visibility for viewers of this link: shared (everyone reads every comment) or private (each verified viewer sees only their own threads and the team''s replies). Existing threads keep the mode they were created in.';

alter table public.comment_threads
  add column if not exists visibility text not null default 'shared'
    constraint comment_threads_visibility_check
    check (visibility in ('shared', 'private'));

alter table public.comment_threads
  add column if not exists party_key text null;

alter table public.comment_threads
  add constraint comment_threads_party_key_check
  check (
    party_key is null
    or (visibility = 'private' and party_key ~ '^[0-9a-f]{64}$')
  );

comment on column public.comment_threads.visibility is
  'The mode the thread was created in (shared or private). Never changed by the link option.';

comment on column public.comment_threads.party_key is
  'Private threads: keyed hash of link id and the verified viewer email that started the thread. Null for shared threads and for private threads started by the team (team-only).';

create index if not exists idx_comment_threads_link_doc_party_updated_desc
  on public.comment_threads (link_id, document_id, party_key, updated_at desc)
  where visibility = 'private';
