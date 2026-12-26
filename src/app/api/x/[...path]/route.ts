import { handleExtensionRouteRequest } from "@/extensions/server";

// Add-on routes. Without an add-on, or when no add-on route matches, every
// request answers 404.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Reading a large document's text or drawing a page takes up to 90 seconds.
export const maxDuration = 120;

type Context = RouteContext<"/api/x/[...path]">;

const handle = async (request: Request, context: Context) => {
  const { path } = await context.params;
  return handleExtensionRouteRequest(request, path ?? []);
};

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
