import { createClient } from "npm:@supabase/supabase-js@2.119.0";

// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected by the platform
export const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);