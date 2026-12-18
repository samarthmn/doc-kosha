import { documentConvertJobHandler } from "@/server/jobs/documentConvert";
import { registerJobHandler } from "@/server/jobs/registry";

let registered = false;

/**
 * Registers every core job handler once. Add a core job type here
 * (`room.zip` and `room.zip.cleanup` arrive with the background room ZIP).
 */
export const registerCoreJobHandlers = (): void => {
  if (registered) return;
  registered = true;
  registerJobHandler(documentConvertJobHandler);
};
