import { docs } from "collections/server";
import { loader } from "fumadocs-core/source";

/** Every help page under /docs, and the tree for its sidebar. */
export const docsSource = loader({
  baseUrl: "/docs",
  source: docs.toFumadocsSource(),
});
