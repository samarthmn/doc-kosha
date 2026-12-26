import { createClient } from "@supabase/supabase-js";

// Stands in for src/lib/supabase/serverClient.ts in the billing tests: the
// workspace owner is signed in, without Next's request cookies.

export const OWNER = {
  id: "00000000-0000-4000-8000-0000000000aa",
  email: "owner@example.test",
};

export const createSupabaseServerClient = async () => {
  const client = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
    "dummy",
  );
  client.auth.getUser = (async () => ({
    data: { user: OWNER },
    error: null,
  })) as unknown as typeof client.auth.getUser;
  return client;
};
