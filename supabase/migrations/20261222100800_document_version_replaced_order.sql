-- Pre-AI, items 18 and 21 (DK-82 F11): a previous version is ordered by the
-- moment it stopped being current, not by the moment its archive row was
-- written.
--
-- Additive only: one table, two trigger functions and their triggers. No
-- existing row changes.
--
-- Why: a guarded replace (redaction apply, DK-82 F5) commits the conditional
-- pointer update first and archives the file it replaced in a later
-- statement. replaced_at defaults to the time the archive row is inserted,
-- so when an upload archived and replaced the redacted file in between, the
-- file before the redaction looked newer than the redacted one. Retention
-- keeps the newest replaced_at first and dropped the redacted version, the
-- one current just before the latest.
--
-- How:
--   1) Each change of documents.storage_path records the file it replaced
--      and the moment, in the same transaction as the pointer update
--      (public.document_file_replacements).
--   2) An archive row whose file is no longer the document's current file
--      (an archive made after the pointer moved on) takes replaced_at from
--      the latest recorded replacement of that file. An archive of the
--      current file (made before the pointer moves: upload, replace route,
--      restore) keeps its default, as before.
--
-- The moment is clock_timestamp() inside the update, after the row lock is
-- held, so it is earlier than any later replacement of the same document and
-- earlier than the archive of the file that replaced it (that archive is
-- written by a later transaction that read the new file).
--
-- Nobody reads or writes the new table through PostgREST; only the two
-- trigger functions use it.

-- ------------------------------------------------------------
-- 1) Replacements of the current file
-- ------------------------------------------------------------

create table public.document_file_replacements (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents (id) on delete cascade,
  -- The file that stopped being current.
  storage_path text not null,
  replaced_at timestamptz not null
);

create index document_file_replacements_lookup_idx
  on public.document_file_replacements (document_id, storage_path, replaced_at desc);

alter table public.document_file_replacements enable row level security;

revoke all on table public.document_file_replacements from public, anon, authenticated;
grant select on table public.document_file_replacements to service_role;

comment on table public.document_file_replacements is
  'When each file of a document stopped being current (DK-82 F11). Written by a trigger on documents; read by the archive trigger on document_versions. Rows older than a day are removed on the next replacement of the same document.';

create or replace function public.record_document_file_replacement()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_replaced_at timestamptz := clock_timestamp();
begin
  insert into public.document_file_replacements (document_id, storage_path, replaced_at)
  values (old.id, old.storage_path, v_replaced_at);

  -- A late archive is written by the same request as the replacement,
  -- moments later. Older rows of this document are no longer needed.
  delete from public.document_file_replacements replacement
  where replacement.document_id = old.id
    and replacement.replaced_at < v_replaced_at - interval '1 day';

  return null;
end;
$$;

revoke execute on function public.record_document_file_replacement()
  from public, anon, authenticated;

create trigger documents_record_file_replacement
after update of storage_path on public.documents
for each row
when (old.storage_path is distinct from new.storage_path)
execute function public.record_document_file_replacement();

-- ------------------------------------------------------------
-- 2) A late archive takes the moment its file was replaced
-- ------------------------------------------------------------

create or replace function public.order_late_document_version_archive()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current_storage_path text;
  v_replaced_at timestamptz;
begin
  select current_document.storage_path
  into v_current_storage_path
  from public.documents current_document
  where current_document.id = new.document_id;

  -- The archived file is still current: the archive is made before the
  -- pointer moves, and its default replaced_at is already in order.
  if v_current_storage_path is null
    or v_current_storage_path = new.storage_path then
    return new;
  end if;

  select max(replacement.replaced_at)
  into v_replaced_at
  from public.document_file_replacements replacement
  where replacement.document_id = new.document_id
    and replacement.storage_path = new.storage_path;

  if v_replaced_at is not null and v_replaced_at < new.replaced_at then
    new.replaced_at := v_replaced_at;
  end if;

  return new;
end;
$$;

revoke execute on function public.order_late_document_version_archive()
  from public, anon, authenticated;

create trigger document_versions_order_late_archive
before insert on public.document_versions
for each row
execute function public.order_late_document_version_archive();
