import { handleExtensionWellKnownRequest } from "@/extensions/server";

// Public documents of the add-on under /.well-known/. A file in
// public/.well-known/ comes first. Without an add-on, or for a path it does
// not answer, every request is a 404.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ path?: string[] }> };

const handle = async (request: Request, context: Context) => {
  const { path } = await context.params;
  return handleExtensionWellKnownRequest(request, path ?? []);
};

export const GET = handle;
export const HEAD = handle;
export const OPTIONS = handle;
