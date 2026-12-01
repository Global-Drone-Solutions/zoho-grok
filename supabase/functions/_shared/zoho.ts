import { db } from "./db.ts";

const ACCOUNTS = Deno.env.get("ZOHO_ACCOUNTS_URL")!;
const API = `${Deno.env.get("ZOHO_API_DOMAIN")}/crm/${Deno.env.get("ZOHO_API_VERSION") ?? "v8"}`;

// Fields synced from Zoho (max 50 per request). Free text and personal data are excluded on purpose.
// Source, Medium_Category_Type, Deal_Amount and Products_Lookup are not readable with the current token.
export const DEAL_FIELDS = [
  "Deal_Name", "Stage", "Pipeline", "Forecast_Category__s", "Probability", "Amount", "Expected_Revenue",
  "Owner", "Account_Name", "Closing_Date", "Created_Time", "Modified_Time", "Type", "Lead_Source",
  "Lead_Type", "Campaign_Source", "Reason_For_Loss__s",
  "ReOC", "RePL", "AROC", "Certificate_III", "MR25E", "CRP", "SCOW", "RePLMAPE",
  "Medium_Category_Endorsement_Type", "Course_Location", "Prospective_Start_Date_Time",
  "Discount_Type", "Discount_Amount", "Discounted_Price", "Account_Paid_Conf",
  "Books_Quote_Status", "Affiliate_Code", "Referrer_Code", "Coupon_Code", "Product_1", "Currency",
];

// This org's closed stages (custom names)
export const CLOSED_STAGES = ["Invoiced (WON)", "PAID (Closed)", "Lost"];

// Option A only: Stage_History fields confirmed by probe (needs a wider Zoho scope)
export const STAGE_HISTORY_FIELDS = [
  "Stage", "Amount", "Closing_Date", "Modified_Time", "Stage_Duration_Calendar_Days",
];

// Zoho expects e.g. 2026-11-24T10:00:00+00:00
export const zohoTime = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "+00:00");

async function refreshAccessToken(): Promise<string> {
  const res = await fetch(`${ACCOUNTS}/oauth/v2/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: Deno.env.get("ZOHO_CLIENT_ID")!,
      client_secret: Deno.env.get("ZOHO_CLIENT_SECRET")!,
      refresh_token: Deno.env.get("ZOHO_REFRESH_TOKEN")!,
    }),
  });
  const json = await res.json();
  if (!res.ok || !json.access_token) {
    throw new Error(`Zoho token refresh failed: ${json.error ?? res.status}`); // never log token values
  }
  // Treat as expired 5 minutes early
  const expiresAt = new Date(Date.now() + (json.expires_in - 300) * 1000).toISOString();
  await db.from("zoho_token")
    .update({ access_token: json.access_token, expires_at: expiresAt, lease_until: null })
    .eq("id", 1);
  return json.access_token;
}

export async function getAccessToken(): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const { data } = await db.from("zoho_token").select("access_token, expires_at").eq("id", 1).single();
    if (data?.access_token && data.expires_at && new Date(data.expires_at) > new Date()) {
      return data.access_token;
    }
    const { data: claimed } = await db.rpc("claim_zoho_refresh_lease", { p_seconds: 30 });
    if (claimed) return await refreshAccessToken();
    await new Promise((r) => setTimeout(r, 1000)); // another instance is refreshing; wait and re-read
  }
  throw new Error("Timed out waiting for Zoho access token");
}

export async function zohoFetch(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  retry = true,
): Promise<Response> {
  const token = await getAccessToken();
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { ...init.headers, Authorization: `Zoho-oauthtoken ${token}` },
  });
  if (res.status === 401 && retry) {
    // Token invalidated early: expire the cache and retry once
    await db.from("zoho_token").update({ expires_at: new Date(0).toISOString() }).eq("id", 1);
    return zohoFetch(path, init, false);
  }
  return res;
}