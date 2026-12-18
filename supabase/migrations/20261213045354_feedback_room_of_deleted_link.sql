-- Review round 1 (F5): a room's feedback list and export kept only feedback
-- whose link still exists (an inner join on links), so feedback from a
-- deleted link (feedback.link_id set to null) vanished from the room.
-- The room a feedback row belongs to, read as a computed field
-- (feedback_data_room_id) by the room's list and export:
-- - feedback that came through a link belongs to the link's room (none for
--   a document link);
-- - once the link is deleted, it belongs to the room it was left on: the
--   room itself, or the room that holds the file.
-- It runs with the caller's rights, so row security still decides which
-- feedback, links and files a member can read.
create function public.feedback_data_room_id(f public.feedback)
returns uuid
language sql
stable
set search_path = ''
as $$
  select case
    when f.link_id is not null then (
      select l.data_room_id
      from public.links l
      where l.id = f.link_id
    )
    when f.resource_type = 'data_room' then f.resource_id
    else (
      select d.data_room_id
      from public.documents d
      where d.id = f.resource_id
    )
  end
$$;

comment on function public.feedback_data_room_id(public.feedback) is
  'The data room a feedback row belongs to: its link''s room, or, once the link is deleted, the room or the room file it was left on.';

revoke all on function public.feedback_data_room_id(public.feedback)
  from public, anon;
grant execute on function public.feedback_data_room_id(public.feedback)
  to authenticated, service_role;
