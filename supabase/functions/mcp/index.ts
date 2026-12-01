import { Hono } from "npm:hono@4.13.17";
import { McpServer, StreamableHttpTransport } from "npm:mcp-lite@0.10.0";
import { z } from "npm:zod@4.6.7";
import { ISSUER, verifyBearer, type Caller } from "../_shared/auth.ts";
import { db } from "../_shared/db.ts";

const NOTES = {
  status:
    "open = Quoting, Quoted, Quote Accepted, Stage 2 - Quotation (legacy); won = Invoiced (WON) + PAID (Closed); lost = Lost; " +
    "legacy = 'Stage 3 - Close' from an old pipeline, meaning unconfirmed, report it separately.",
  revenue: "Amounts are the deal Amount in AUD, after discounts. To split won revenue into invoiced vs paid, group by stage.",
  dates:
    "There is no reliable historical win date. created = when the deal was created in Zoho (default). " +
    "closing = Closing_Date, reliable only for PAID (Closed) deals, so use it with stages=['PAID (Closed)'] " +
    "for 'paid in a period'. Always state which date the numbers are filtered by, " +
    "e.g. 'deals created in 2026 that are now won'.",
  coverage:
    "Product is set on about 54% of deals overall but 87% of 2026 deals; lead source on about 77%. " +
    "The '(not set)' group shows deals missing that value.",
  freshness: "Data is a copy of Zoho refreshed every 15 minutes; data_as_of is the last sync time.",
};

async function dataAsOf(): Promise<string | null> {
  const { data } = await db.from("sync_state").select("last_synced_at").eq("job", "deals").single();
  return data?.last_synced_at ?? null;
}

const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });
const toolError = (message: string) => ({ content: [{ type: "text" as const, text: `Error: ${message}` }], isError: true });

const AggregateInput = z.object({
  group_by: z.enum([
    "none", "status", "stage", "owner", "product", "lead_source", "pipeline", "discount_type",
    "customer_type", "created_month", "created_year", "closing_month",
  ]).default("none"),
  status: z.enum(["all", "open", "won", "lost", "legacy"]).default("all"),
  stages: z.array(z.string()).max(10).optional().describe("Exact stage names"),
  owner: z.string().max(100).optional().describe("Partial, case-insensitive match on the deal owner's name"),
  product: z.string().max(100).optional().describe("Partial match on product or package name, e.g. 'RePL'"),
  lead_source: z.string().max(100).optional().describe("Exact lead source value"),
  date_field: z.enum(["created", "closing"]).default("created"),
  date_from: z.iso.date().optional().describe("YYYY-MM-DD, inclusive"),
  date_to: z.iso.date().optional().describe("YYYY-MM-DD, inclusive"),
});

const FN_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1/mcp`;
const RESOURCE_METADATA_URL = `${FN_URL}/.well-known/oauth-protected-resource`;

const app = new Hono().basePath("/mcp");

// 1. 受保护资源元数据（RFC 9728）：告诉 Grok 去哪里授权
app.get("/.well-known/oauth-protected-resource", (c) =>
  c.json({
    resource: FN_URL,
    authorization_servers: [ISSUER],
    bearer_methods_supported: ["header"],
  }),
);

// 2. 每个请求现建一个 server：无状态，且工具可以按调用者组装（阶段 2 用到）
function buildServer(caller: Caller) {
  const mcp = new McpServer({
    name: "zoho-deals",
    version: "0.1.0",
    schemaAdapter: (s) => z.toJSONSchema(s as z.ZodType),
  });
  mcp.tool("whoami", {
    description:
      "Returns the identity of the current caller. Use only to test the connection.",
    handler: () => ({
      content: [{ type: "text", text: JSON.stringify(caller) }],
    }),
  });

  mcp.tool("aggregate_deals", {
    description:
      "Count deals and total/average Amount (AUD), optionally grouped and filtered. " +
      "Use this for ANY question about how many, how much, totals, averages, rankings, breakdowns or trends " +
      "(group by created_month, created_year or closing_month for trends). " +
      "Results are computed in the database over ALL matching deals, not a sample. " +
      "For a win rate, compare counts for status=won and status=lost. " +
      "Date filters apply to the creation date unless date_field=closing; say which one you used. " +
      "Mention data_as_of in your answer, and mention coverage notes when grouping by product or lead source.",
    inputSchema: AggregateInput,
    handler: async (args: unknown) => {
      console.log("tool_call", JSON.stringify({ email: caller.email, tool: "aggregate_deals" }));
      const parsed = AggregateInput.safeParse(args);
      if (!parsed.success) return toolError(z.prettifyError(parsed.error));
      const a = parsed.data;
      const { data, error } = await db.rpc("aggregate_deals", {
        p_group_by: a.group_by, p_status: a.status, p_stages: a.stages ?? null,
        p_owner: a.owner ?? null, p_product: a.product ?? null, p_lead_source: a.lead_source ?? null,
        p_date_field: a.date_field, p_from: a.date_from ?? null, p_to: a.date_to ?? null,
      });
      if (error) {
        console.error("aggregate_deals failed", error.message);
        return toolError("Query failed. The issue has been logged.");
      }
      return json({ data_as_of: await dataAsOf(), currency: "AUD", filters: a, notes: NOTES, groups: data });
    },
  });

  mcp.tool("pipeline_snapshot", {
    description:
      "Current open pipeline by stage: deal count, total Amount and probability-weighted Amount (AUD). " +
      "Use for 'what is in the pipeline now' or forecast questions. Does not include won, lost or legacy deals.",
    inputSchema: z.object({}),
    handler: async () => {
      console.log("tool_call", JSON.stringify({ email: caller.email, tool: "pipeline_snapshot" }));
      const { data, error } = await db.rpc("pipeline_snapshot");
      if (error) {
        console.error("pipeline_snapshot failed", error.message);
        return toolError("Query failed. The issue has been logged.");
      }
      return json({ data_as_of: await dataAsOf(), currency: "AUD", notes: NOTES, stages: data });
    },
  });
  return mcp;
}

// 3. MCP 入口：未认证一律返回带 resource_metadata 的 401
app.all("/", async (c) => {
  const caller = await verifyBearer(c.req.raw);
  if (!caller) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer resource_metadata="${RESOURCE_METADATA_URL}"`,
      },
    });
  }
  // Temporary allowlist until Phase 2 adds roles and audit logging.
  // Empty ALLOWED_EMAILS means every company account is allowed.
  const allowed = (Deno.env.get("ALLOWED_EMAILS") ?? "")
    .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (allowed.length && !allowed.includes(caller.email.toLowerCase())) {
    return new Response(JSON.stringify({ error: "forbidden" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }
  const handler = new StreamableHttpTransport().bind(buildServer(caller));
  return handler(c.req.raw);
});

Deno.serve(app.fetch);
