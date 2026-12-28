import { createFromSource } from "fumadocs-core/search/server";
import { docsSource } from "@/modules/docs/source";

/** Search of the public help pages (/docs). */
export const { GET } = createFromSource(docsSource, { language: "english" });
