-- Background room ZIP archive records (Sprint 3, task 16).
--
-- One row per `room.zip` background job: who asked for the archive, what it
-- covers, how far the resumable writer has got and, once it is ready, where
-- the archive is stored and when it expires.
--
-- Only the service role touches this table: row-level security is on with no
-- policies. The requester is stored as ids only:
--   member: the workspace member's user id;
--   link:   the link id and a non-secret viewer key (a keyed digest of a
--           random per-browser token held in an HTTP-only cookie).
-- No raw IP address and no credential is stored. While the archive is being
-- prepared, `viewer_email` (the verified email the link already knows) and
-- `link_password_stamp` (the same keyed digest the access cookie carries) let
-- every step repeat the viewer's access check; both are cleared as soon as
-- the job ends.
-- Additive only: nothing existing is changed.

create table public.room_zip_jobs (
  job_id uuid primary key references public.background_jobs (id) on delete cascade,
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  data_room_id uuid not null references public.data_rooms (id) on delete cascade,
  scope text not null check (scope in ('room', 'folder')),
  folder_id uuid,
  requester_kind text not null check (requester_kind in ('member', 'link')),
  requester_user_id uuid,
  link_id uuid references public.links (id) on delete cascade,
  viewer_key text
    check (viewer_key is null or viewer_key ~ '^[A-Za-z0-9_-]{16,128}$'),
  viewer_email text check (viewer_email is null or char_length(viewer_email) <= 320),
  link_password_stamp text
    check (link_password_stamp is null or char_length(link_password_stamp) <= 128),
  -- Changes on every new request under the same job (a retry or a new ZIP).
  run_id uuid not null,
  status text not null default 'preparing'
    check (status in ('preparing', 'ready', 'failed', 'expired')),
  storage_key text,
  archive_name text check (archive_name is null or char_length(archive_name) <= 300),
  size_bytes bigint check (size_bytes is null or size_bytes >= 0),
  file_count integer check (file_count is null or file_count >= 0),
  total_files integer check (total_files is null or total_files >= 0),
  -- The resumable writer's state: offsets, checksums, part list and where the
  -- central-directory records of finished files are kept. Never file bytes.
  writer_state jsonb
    check (writer_state is null or jsonb_typeof(writer_state) = 'object'),
  state_version integer not null default 0 check (state_version >= 0),
  ready_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint room_zip_jobs_requester_shape check (
    (
      requester_kind = 'member'
      and requester_user_id is not null
      and link_id is null
      and viewer_key is null
      and viewer_email is null
      and link_password_stamp is null
    )
    or (
      requester_kind = 'link'
      and link_id is not null
      and viewer_key is not null
      and requester_user_id is null
    )
  ),
  constraint room_zip_jobs_folder_scope check (
    (scope = 'folder') = (folder_id is not null)
  ),
  constraint room_zip_jobs_ready_has_archive check (
    status <> 'ready'
    or (storage_key is not null and size_bytes is not null and expires_at is not null)
  )
);

create index room_zip_jobs_workspace_idx
  on public.room_zip_jobs (workspace_id);

create index room_zip_jobs_room_idx
  on public.room_zip_jobs (data_room_id);

create index room_zip_jobs_member_idx
  on public.room_zip_jobs (requester_user_id, data_room_id, updated_at desc)
  where requester_kind = 'member';

create index room_zip_jobs_viewer_idx
  on public.room_zip_jobs (link_id, viewer_key, data_room_id, updated_at desc)
  where requester_kind = 'link';

create index room_zip_jobs_expires_idx
  on public.room_zip_jobs (expires_at)
  where status = 'ready';

alter table public.room_zip_jobs enable row level security;

revoke all on table public.room_zip_jobs from public, anon, authenticated;
grant select, insert, update, delete on table public.room_zip_jobs to service_role;
