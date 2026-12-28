import assert from "node:assert/strict";
import test from "node:test";

import { readDocumentPageParam } from "../../src/components/documents/internal/documentPageLink";
import { resolveRoomAccess } from "../../src/modules/data-rooms/roomAccessLevel";
import { formatPageList } from "../../src/modules/documents/pageList";

test("?page= names a page from 1, and nonsense names none", () => {
  const read = (query: string) =>
    readDocumentPageParam(new URLSearchParams(query));
  assert.equal(read("page=7"), 7);
  assert.equal(read("page=%207%20"), 7);
  assert.equal(read("page=9999999"), 9_999_999);
  for (const query of [
    "",
    "page=",
    "page=0",
    "page=-3",
    "page=1.5",
    "page=07",
    "page=7a",
    "page=1e3",
    "page=99999999",
    "p=7",
  ]) {
    assert.equal(read(query), null, query);
  }
});

test("page numbers are listed as people read them", () => {
  assert.equal(formatPageList([]), "");
  assert.equal(formatPageList([2]), "page 3");
  assert.equal(formatPageList([8, 1, 3, 4, 5, 4]), "pages 2, 4–6, 9");
});

test("the higher of two access levels counts for a room", () => {
  const level = (
    dataRoomsAccessAll: "none" | "viewer" | "editor",
    explicitAccessLevel: "none" | "viewer" | "editor",
    isOwner = false,
  ) => {
    const access = resolveRoomAccess({
      isOwner,
      dataRoomsAccessAll,
      explicitAccessLevel,
    });
    return `${access.effectiveAccessLevel} by ${access.accessSource}`;
  };
  assert.equal(level("viewer", "editor"), "editor by explicit");
  assert.equal(level("editor", "viewer"), "editor by all_data_rooms");
  assert.equal(level("viewer", "none"), "viewer by all_data_rooms");
  assert.equal(level("none", "viewer"), "viewer by explicit");
  assert.equal(level("none", "none"), "none by none");
  assert.equal(level("none", "none", true), "editor by owner");
});
