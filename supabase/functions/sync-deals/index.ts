import { db } from "../_shared/db.ts";
import { CLOSED_STAGES, DEAL_FIELDS, STAGE_HISTORY_FIELDS, zohoFetch, zohoTime } from "../_shared/zoho.ts";

// deno-lint-ignore no-explicit-any
type ZohoRecord = Record<string, any>;

const HISTORY_BATCH = 150; // option A: stage history calls per run

const toRow = (d: ZohoRecord) => ({
  id: d.id,
  deal_name: d.Deal_Name ?? null,
  stage: d.Stage ?? null,
  pipeline: d.Pipeline ?? null,
  forecast_category: d.Forecast_Category__s ?? null,
  probability: d.Probability ?? null,
  amount: d.Amount ?? null,
  expected_revenue: d.Expected_Revenue ?? null,
  owner_id: d.Owner?.id ?? null,
  owner_name: d.Owner?.name ?? null,
  account_name: d.Account_Name?.name ?? null,
  product_name: d.Product_1 ?? null,
  lead_source: d.Lead_Source ?? null,
  course_location: d.Course_Location ?? null,
  discount_type: d.Discount_Type ?? null,
  closing_date: d.Closing_Date ?? null,
  created_time: d.Created_Time ?? null,
  modified_time: d.Modified_Time ?? null,
  deleted_at: null, // a deal restored from the recycle bin reappears; clear the flag
  raw: d,
  synced_at: new Date().toISOString(),
});

// Page through Deals; page_token is required beyond 2,000 records
async function* fetchDeals(since?: string) {
  let pageToken: string | undefined;
  while (true) {
    const q = new URLSearchParams({ fields: DEAL_FIELDS.join(","), per_page: "200", approved: "both" });
    if (pageToken) q.set("page_token", pageToken);
    const headers: Record<string, string> = since ? { "If-Modified-Since": since } : {};
    const res = await zohoFetch(`/Deals?${q}`, { headers });
    if (res.status === 204 || res.status === 304) return; // nothing (new)
    if (!res.ok) throw new Error(`GET /Deals ${res.status}: ${await res.text()}`);
    const json = await res.json();
    yield json.data as ZohoRecord[];
    if (!json.info?.more_records) return;
    pageToken = json.info.next_page_token;
  }
}

async function* fetchDeleted(since: string) {
  for (let page = 1; ; page++) {
    const res = await zohoFetch(`/Deals/deleted?type=all&per_page=200&page=${page}`, {
      headers: { "If-Modified-Since": since },
    });
    if (res.status === 204 || res.status === 304) return;
    if (!res.ok) throw new Error(`GET /Deals/deleted ${res.status}: ${await res.text()}`);
    const json = await res.json();
    yield json.data as { id: string; deleted_time: string }[];
    if (!json.info?.more_records) return;
  }
}

async function zohoCount(): Promise<number> {
  const res = await zohoFetch(`/Deals/actions/count`);
  if (!res.ok) throw new Error(`count ${res.status}: ${await res.text()}`);
  return (await res.json()).count;
}

async function syncDeals(mode: "full" | "incremental", lastSyncedAt: string | null) {
  let upserted = 0, deleted = 0;
  const seen: string[] = [];

  // Incremental: go back 2 extra minutes to cover clock skew; re-upserting is harmless
  const since = mode === "incremental" && lastSyncedAt
    ? zohoTime(new Date(new Date(lastSyncedAt).getTime() - 120_000))
    : undefined;

  for await (const page of fetchDeals(since)) {
    const rows = page.map(toRow);
    const { error } = await db.from("deals").upsert(rows, { onConflict: "id" });
    if (error) throw error;
    upserted += rows.length;
    seen.push(...rows.map((r) => r.id));
  }

  if (mode === "incremental") {
    for await (const page of fetchDeleted(since!)) {
      for (const d of page) {
        const { error } = await db.from("deals")
          .update({ deleted_at: d.deleted_time }).eq("id", d.id).is("deleted_at", null);
        if (error) throw error;
        deleted++;
      }
    }
  } else {
    // Full: check the count before marking anything deleted, so a partial fetch can't wipe data
    // Zoho's count API reports a few records that Get Records and the UI never show,
    // so it is logged for reference but not used as the completeness check.
    const zohoTotal = await zohoCount();

    // Treat a run that fetched far fewer records than we already hold as a partial fetch
    const { count: localActive, error: countError } = await db.from("deals")
      .select("id", { count: "exact", head: true }).is("deleted_at", null);
    if (countError) throw countError;
    if (localActive && seen.length < localActive * 0.98) {
      return {
        mode, upserted, deleted: 0,
        partial_fetch_suspected: { fetched: seen.length, local_active: localActive, zoho_count: zohoTotal },
      };
    }

    const { data, error } = await db.rpc("mark_missing_deals_deleted", { p_ids: seen });
    if (error) throw error;
    deleted = data ?? 0;
    return { mode, upserted, deleted, zoho_count: zohoTotal };
  }

  return { mode, upserted, deleted };
}

// Option A only: requires a Zoho token with access to Stage_History
async function syncHistory() {
  const { data: todo, error } = await db.rpc("deals_needing_history", {
    p_stages: CLOSED_STAGES, p_limit: HISTORY_BATCH,
  });
  if (error) throw error;

  let processed = 0;
  const failed: string[] = [];

  for (const deal of todo as { id: string; stage: string }[]) {
    const res = await zohoFetch(
      `/Deals/${deal.id}/Stage_History?fields=${STAGE_HISTORY_FIELDS.join(",")}&per_page=200`,
    );
    if (res.status !== 204 && !res.ok) {
      console.error(`Stage_History ${deal.id} ${res.status}: ${await res.text()}`);
      failed.push(deal.id); // leave unmarked so the next run retries
      continue;
    }
    const rows: ZohoRecord[] = res.status === 204 ? [] : ((await res.json()).data ?? []);

    if (rows.length) {
      const { error } = await db.from("deal_stage_history").upsert(
        rows.map((h) => ({
          id: h.id,
          deal_id: deal.id,
          stage: h.Stage ?? null,
          changed_at: h.Modified_Time ?? null,
          amount: h.Amount ?? null,
          closing_date: h.Closing_Date ?? null,
          raw: h,
        })),
        { onConflict: "id" },
      );
      if (error) throw error;
    }

    const { error: markError } = await db.from("deals")
      .update({ history_synced_stage: deal.stage, history_synced_at: new Date().toISOString() })
      .eq("id", deal.id);
    if (markError) throw markError;
    processed++;
  }

  return { mode: "history", processed, failed: failed.length, more_pending: todo.length === HISTORY_BATCH };
}

Deno.serve(async (req) => {
  if (req.headers.get("x-cron-secret") !== Deno.env.get("CRON_SECRET")) {
    return new Response("forbidden", { status: 403 });
  }

  const requested = new URL(req.url).searchParams.get("mode") ?? "incremental";
  const job = requested === "history" ? "stage_history" : "deals";
  const startedAt = new Date();

  try {
    let result: Record<string, unknown>;
    if (requested === "history") {
      result = await syncHistory();
    } else {
      const { data: state } = await db.from("sync_state").select("last_synced_at").eq("job", "deals").single();
      const mode = requested === "full" || !state?.last_synced_at ? "full" : "incremental";
      result = await syncDeals(mode, state?.last_synced_at ?? null);
    }

    await db.from("sync_state").update({
      last_synced_at: startedAt.toISOString(), // start time, so changes made during the run are picked up next time
      last_run_at: new Date().toISOString(),
      last_status: "partial_fetch_suspected" in result ? "warning" : "ok",
      last_error: null,
      last_result: result,
    }).eq("job", job);

    return Response.json(result);
  } catch (e) {
    await db.from("sync_state").update({
      last_run_at: new Date().toISOString(),
      last_status: "error",
      last_error: String(e),
    }).eq("job", job);
    return Response.json({ error: String(e) }, { status: 500 });
  }
});