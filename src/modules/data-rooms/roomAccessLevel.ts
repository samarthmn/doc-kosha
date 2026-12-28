export type RoomAccessLevel = "none" | "viewer" | "editor";
export type RoomAccessSource = "owner" | "all_data_rooms" | "explicit" | "none";

const RANK: Record<RoomAccessLevel, number> = { none: 0, viewer: 1, editor: 2 };

/**
 * What a member may do in one room, as `can_access_data_room` and
 * `can_edit_data_room` decide it: the access to every room and the access to
 * this room both count, so the higher level wins. `accessSource` names the one
 * that gave it.
 */
export const resolveRoomAccess = (member: {
  isOwner: boolean;
  dataRoomsAccessAll: RoomAccessLevel;
  explicitAccessLevel: RoomAccessLevel;
}): {
  effectiveAccessLevel: RoomAccessLevel;
  accessSource: RoomAccessSource;
} => {
  if (member.isOwner) {
    return { effectiveAccessLevel: "editor", accessSource: "owner" };
  }
  const { dataRoomsAccessAll, explicitAccessLevel } = member;
  if (RANK[explicitAccessLevel] > RANK[dataRoomsAccessAll]) {
    return {
      effectiveAccessLevel: explicitAccessLevel,
      accessSource: "explicit",
    };
  }
  return dataRoomsAccessAll === "none"
    ? { effectiveAccessLevel: "none", accessSource: "none" }
    : {
        effectiveAccessLevel: dataRoomsAccessAll,
        accessSource: "all_data_rooms",
      };
};
