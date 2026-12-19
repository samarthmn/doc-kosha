-- Server-finished uploads (Sprint 3, task 12).
--
-- One completion key per uploaded object. POST /api/documents/finish-upload
-- claims the key for the object's storage path before it records the
-- document, and marks it completed with the document id afterwards. A repeated
-- or interrupted finish for the same storage path therefore returns the same
-- document instead of creating a second one, and two finishes racing for the
-- same object cannot both record it.
--
-- Only the service role touches this table: row-level security is on with no
-- policies. The document itself is still inserted with the user's session, so
-- the documents policies apply as before.
-- Additive only: nothing existing is changed.

create table public.upload_completions (
  storage_path text primary key
    check (char_length(storage_path) between 1 and 2048),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id uuid not null,
  kind text not null check (kind in ('insert', 'replace')),
  status text not null default 'pending'
    check (status in ('pending', 'completed')),
  document_id uuid references public.documents (id) on delete set null,
  claim_token uuid not null,
  claimed_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint upload_completions_completed_has_time check (
    status <> 'completed' or completed_at is not null
  )
);

create index upload_completions_workspace_idx
  on public.upload_completions (workspace_id, claimed_at desc);

alter table public.upload_completions enable row level security;

revoke all on table public.upload_completions from public, anon, authenticated;
grant select, insert, update, delete on table public.upload_completions to service_role;

comment on table public.upload_completions is
  'Completion keys for server-finished uploads, keyed by storage path. Service role only.';
