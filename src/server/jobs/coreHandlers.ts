import { roomInventoryJobHandler } from "@/modules/data-rooms/server/roomInventory";
import { derivedContentCleanupJobHandler } from "@/modules/documents/server/derivedContent";
import { workspaceCleanupJobHandler } from "@/modules/settings/server/workspaceCleanup";
import { documentConvertJobHandler } from "@/server/jobs/documentConvert";
import { registerJobHandler } from "@/server/jobs/registry";
import {
  roomZipCleanupJobHandler,
  roomZipJobHandler,
} from "@/server/jobs/roomZip";

let registered = false;

/** Registers every core job handler once. Add a core job type here. */
export const registerCoreJobHandlers = (): void => {
  if (registered) return;
  registered = true;
  registerJobHandler(documentConvertJobHandler);
  registerJobHandler(roomZipJobHandler);
  registerJobHandler(roomZipCleanupJobHandler);
  registerJobHandler(roomInventoryJobHandler);
  registerJobHandler(derivedContentCleanupJobHandler);
  registerJobHandler(workspaceCleanupJobHandler);
};
