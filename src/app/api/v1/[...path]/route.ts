import { handleExtensionApiV1Request } from "@/extensions/server";

// The public REST API, version 1: the add-on's routes with `prefix: "v1"`.
// Without an add-on that implements it, or with `REST_API=off`, every path
// and method answers 404.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = RouteContext<"/api/v1/[...path]">;

const handle = async (request: Request, context: Context) => {
  const { path } = await context.params;
  return handleExtensionApiV1Request(request, path ?? []);
};

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const OPTIONS = handle;
