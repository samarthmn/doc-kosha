-- Pre-AI: the owner's audit log shows file and room changes.
--
-- Until now a new file for a document (a replacement, a redaction or a
-- restored version) left no audit entry at all, a room's new name or
-- description left one only when the API made the change, and the audit
-- screen did not list that one.
--
-- Additive only. No existing entry changes, and signatures and rights of the
-- two existing functions stay as they were:
--   1) record_document_file_audit(...), new, service role only: one entry for
--      a new file, written by the server after the change;
--   2) a trigger on data_rooms for a name or description changed in a
--      signed-in session (update_data_room_for_caller, which has no session,
--      still writes its own entry);
--   3) audit_event_action and audit_event_is_listed know these entries.

-- ------------------------------------------------------------
-- 1) A document's new file
-- ------------------------------------------------------------

create or replace function public.record_document_file_audit(
  p_workspace_id uuid,
  p_document_id uuid,
  p_change text,
  p_actor jsonb
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_title text;
  v_data_room_id uuid;
begin
  if p_change is null or p_change not in ('replaced', 'redacted', 'restored') then
    raise exception 'unsupported file change' using errcode = '22023';
  end if;

  select d.title, d.data_room_id
    into v_title, v_data_room_id
  from public.documents d
  where d.id = p_document_id
    and d.workspace_id = p_workspace_id;
  if not found then
    return false;
  end if;

  perform public.organize_record_audit_event(
    p_actor, p_workspace_id, 'update', 'documents', p_change,
    p_document_id, v_data_room_id, p_document_id,
    null, jsonb_build_object('title', v_title)
  );
  return true;
end;
$$;

comment on function public.record_document_file_audit(uuid, uuid, text, jsonb) is
  'Records that a document''s file was replaced, redacted or restored, with its explicit actor. False when the document is not in the workspace. Service role only.';

alter function public.record_document_file_audit(uuid, uuid, text, jsonb) owner to postgres;
revoke all on function public.record_document_file_audit(uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.record_document_file_audit(uuid, uuid, text, jsonb) to service_role;

-- ------------------------------------------------------------
-- 2) A room's name or description, changed in the app
-- ------------------------------------------------------------

create or replace function public.record_data_room_details_audit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    return null;
  end if;
  perform public.organize_record_audit_event(
    jsonb_build_object('type', 'member', 'userId', auth.uid()),
    new.workspace_id, 'update', 'data_rooms', null,
    new.id, new.id, null,
    to_jsonb(old), to_jsonb(new)
  );
  return null;
end;
$$;

revoke all on function public.record_data_room_details_audit() from public, anon, authenticated;

create trigger audit_data_room_details_trigger
after update of name, description on public.data_rooms
for each row
when (
  old.name is distinct from new.name
  or old.description is distinct from new.description
)
execute function public.record_data_room_details_audit();

-- ------------------------------------------------------------
-- 3) Names and listing of these entries. Each body is the one it had
--    (20261218100100_audit_actor.sql, 20261218100200_audit_log_paging.sql)
--    plus the new cases.
-- ------------------------------------------------------------

create or replace function public.audit_event_action(
  p_event_type text,
  p_resource_type text,
  p_metadata jsonb
)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  v_event text := lower(trim(both from coalesce(p_event_type, '')));
  v_resource text := lower(
    trim(
      both from coalesce(
        nullif(trim(both from coalesce(p_resource_type, '')), ''),
        case when jsonb_typeof(p_metadata) = 'object' then p_metadata->>'table' end,
        ''
      )
    )
  );
  v_subject text;
begin
  v_resource := case v_resource
    when 'document' then 'documents'
    when 'data_room' then 'data_rooms'
    when 'link' then 'links'
    else v_resource
  end;

  if v_resource = 'documents' then
    if v_event = 'insert' then return 'document.uploaded'; end if;
    if v_event = 'update'
      and jsonb_typeof(p_metadata) = 'object'
      and p_metadata->>'change' in ('replaced', 'redacted', 'restored') then
      return 'document.' || (p_metadata->>'change');
    end if;
    if v_event = 'update' then return 'document.renamed'; end if;
    if v_event = 'delete' then return 'document.deleted'; end if;
  elsif v_resource = 'data_rooms' then
    if v_event = 'insert' then return 'data_room.created'; end if;
  elsif v_resource = 'data_room_documents' then
    if v_event = 'insert' then return 'document.uploaded'; end if;
    if v_event = 'delete' then return 'document.deleted'; end if;
  elsif v_resource = 'folders' then
    if v_event = 'insert' then return 'folder.created'; end if;
    if v_event = 'update' then return 'folder.renamed'; end if;
    if v_event = 'delete' then return 'folder.deleted'; end if;
  elsif v_resource = 'links' then
    if v_event = 'insert' then return 'link.created'; end if;
    if v_event = 'update' then return 'link.updated'; end if;
    if v_event = 'delete' then return 'link.deleted'; end if;
  elsif v_resource = 'data_room_members' then
    if v_event = 'insert' then return 'room_access.granted'; end if;
    if v_event = 'delete' then return 'room_access.revoked'; end if;
  end if;

  case v_event
    when 'document_viewed' then return 'document.viewed';
    when 'document_downloaded' then return 'document.downloaded';
    when 'data_room_opened' then return 'data_room.opened';
    when 'data_room_zip_downloaded' then return 'data_room.zip_downloaded';
    when 'comment_thread_created' then return 'comment_thread.created';
    when 'comment_reply_sent' then return 'comment_thread.replied';
    when 'comment_thread_resolved' then return 'comment_thread.resolved';
    when 'comment_thread_unresolved' then return 'comment_thread.reopened';
    else null;
  end case;

  if v_event in ('insert', 'update', 'delete') then
    v_subject := coalesce(nullif(regexp_replace(v_resource, 's$', ''), ''), 'resource');
    return v_subject || '.' || case v_event
      when 'insert' then 'created'
      when 'update' then 'updated'
      else 'deleted'
    end;
  end if;

  return coalesce(nullif(v_resource, ''), 'resource') || '.' || coalesce(nullif(v_event, ''), 'event');
end;
$$;

create or replace function public.audit_event_is_listed(
  p_event_type text,
  p_resource_type text,
  p_data_room_id uuid,
  p_metadata jsonb
)
returns boolean
language sql
immutable
set search_path = public
as $$
  with entry as (
    select
      lower(coalesce(p_event_type, '')) as ev,
      lower(coalesce(p_resource_type, '')) as res,
      -- The screen read old/new only from trigger entries (metadata with
      -- "table" or "operation").
      case
        when jsonb_typeof(p_metadata) = 'object'
          and (p_metadata ? 'table' or p_metadata ? 'operation')
          then p_metadata
      end as meta
  )
  select case
    when i.ev like 'comment\_%' then true
    when i.res = 'documents' then
      case
        when i.ev in ('insert', 'delete') then true
        -- A new file: replaced, redacted or restored.
        when i.ev = 'update'
          and i.meta->>'change' in ('replaced', 'redacted', 'restored') then true
        when i.ev = 'update' then
          coalesce(
            jsonb_typeof(i.meta->'old'->'title') = 'string'
            and jsonb_typeof(i.meta->'new'->'title') = 'string'
            and trim(both from i.meta->'old'->>'title')
              <> trim(both from i.meta->'new'->>'title'),
            false
          )
        else false
      end
    when i.res = 'data_rooms' then
      case
        when i.ev = 'insert' then true
        -- A new name or description. An empty description is left out of the
        -- saved row, so a missing key counts as empty.
        when i.ev = 'update' then
          coalesce(
            jsonb_typeof(i.meta->'old') = 'object'
            and jsonb_typeof(i.meta->'new') = 'object'
            and (
              i.meta->'old'->>'name' is distinct from i.meta->'new'->>'name'
              or i.meta->'old'->>'description'
                is distinct from i.meta->'new'->>'description'
            ),
            false
          )
        else false
      end
    when i.res = 'links' then i.ev in ('insert', 'update', 'delete')
    when i.res = 'data_room_documents' then i.ev in ('insert', 'delete')
    when i.res = 'folders' then
      case
        when p_data_room_id is null then false
        when i.ev in ('insert', 'delete') then true
        when i.ev = 'update' then
          coalesce(
            jsonb_typeof(i.meta->'old'->'name') = 'string'
            and jsonb_typeof(i.meta->'new'->'name') = 'string'
            and trim(both from i.meta->'old'->>'name')
              <> trim(both from i.meta->'new'->>'name'),
            false
          )
        else false
      end
    when i.res = 'data_room_members' then i.ev in ('insert', 'delete')
    else false
  end
  from entry i;
$$;
