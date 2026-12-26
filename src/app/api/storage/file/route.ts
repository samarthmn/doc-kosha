import type { NextRequest } from "next/server";
import { createSupabaseServerClient } from "@/lib/supabase/serverClient";
import { presignGetObject } from "@/server/storage";
import { handleStorageFileRequest } from "./handler";

const deps = {
  createSupabaseServerClient,
  presignGetObject,
  fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
};

export async function GET(req: NextRequest) {
  return handleStorageFileRequest(req, deps);
}

export async function HEAD(req: NextRequest) {
  return handleStorageFileRequest(req, deps);
}
