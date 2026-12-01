# CLAUDE.md

Context and rules for AI assistants working in this repository. Read this before changing anything. Human-facing documentation is in `README.md`.

## What this project is

A remote MCP server that lets company staff query Zoho CRM Deals from Grok. Staff authenticate with their company Microsoft account through Supabase Auth acting as an OAuth 2.1 authorization server. A sync job copies Deals from Zoho into Postgres every 15 minutes using one read-only integration account; query tools (Phase 3) will answer statistics from that copy.

Two goals drive every design decision:

1. **Accurate statistics**: totals, counts, rankings and trends are computed in Postgres, never by the model adding up records.
2. **No per-user Zoho licence**: staff never authenticate to Zoho. Access control for staff is enforced in this server's code.

## Current state

- **Phase 0 done**: OAuth sign-in chain works end to end in MCP Inspector and Grok. The only MCP tool is `whoami`.
- **Phase 1 done**: `sync-deals` keeps `deals` in step with Zoho (incremental every 15 minutes, full daily). Stage changes are recorded by a trigger into `deal_stage_events`. Data profiling is complete; business definitions are below.
- **Phases 2–5 not started**: roles/rate limit/audit framework (2), read tools (3), testing (4), manager-only writes (5). Do not assume `user_roles`, `audit_log`, analytics RPC functions or query tools exist unless you find them in the code.

## Stack and layout

- Runtime: **Deno** on Supabase Edge Functions. Imports use `npm:` specifiers pinned to exact versions.
- `supabase/functions/_shared/auth.ts`: `verifyBearer(req)` returns `{ userId, email, clientId }` or `null`.
- `supabase/functions/_shared/db.ts`: service-role Supabase client.
- `supabase/functions/_shared/zoho.ts`: `DEAL_FIELDS`, `CLOSED_STAGES`, `STAGE_HISTORY_FIELDS`, cached access token with a lease (`claim_zoho_refresh_lease`), `zohoFetch()`.
- `supabase/functions/mcp/index.ts`: Hono app with `basePath("/mcp")`, mcp-lite `McpServer` + `StreamableHttpTransport`, a fresh server built per request (stateless).
- `supabase/functions/sync-deals/index.ts`: modes `incremental`, `full`, `history` (option A, unscheduled). Authenticated by the `x-cron-secret` header.
- `supabase/migrations/`: schema, trigger, functions, `deal_milestones` view, cron jobs. Secrets are never in migrations.
- `consent/index.html`: static consent page on Netlify using supabase-js from esm.sh.

Key values (not secrets): Supabase ref `uhwqdkinzofhvdmjumqa`, region `ap-southeast-2`; issuer `https://uhwqdkinzofhvdmjumqa.supabase.co/auth/v1`; consent site `zoho-grok-consent.netlify.app`; company email domain `gdronesolutions.com`; Zoho AU data centre (`accounts.zoho.com.au`, `www.zohoapis.com.au`), API `v8`.

## Data model

| Object | Notes |
| --- | --- |
| `deals` | Columns for common fields plus `raw` jsonb with every synced field. `deleted_at` is a soft delete; always filter `deleted_at is null` |
| `deal_stage_events` | Written only by the `deals_stage_change` trigger. `observed_at` is Zoho `Modified_Time` at the change. Initial historical load creates no events |
| `deal_stage_history` | Option A; empty |
| `deal_milestones` | View: `won_at`, `paid_at`, `lost_at` from both sources above. `security_invoker = true` |
| `sync_state` | Jobs `deals` and `stage_history`; `last_status` is `ok`, `warning` or `error` |
| `zoho_token` | Single row cache; do not read tokens from it in tools |

All tables: RLS on, no policies, revoked from `anon` and `authenticated`. Keep it that way; access goes through Edge Functions with the service role.

## Business definitions

- Stages (custom names, never use Zoho defaults like `Closed Won`):
  - Open: `Quoting`, `Quoted`, `Quote Accepted`, `Stage 2 - Quotation` (legacy)
  - Won: `Invoiced (WON)`, `PAID (Closed)`
  - Lost: `Lost`
  - Legacy, meaning unconfirmed: `Stage 3 - Close` (2023–2025). Report separately; do not count as won or open until the user confirms.
- Revenue is `Amount` (AUD).
- Win date is `deal_milestones.won_at`, which exists only for changes after Phase 1 went live. Never use `Closing_Date` as a win date. `Closing_Date` is filled for all `PAID (Closed)` deals and may be used as an approximate historical paid date, labelled as such.
- Product/course is `Product_1` (54% filled overall, 87% for 2026). Course tick boxes (ReOC, RePL, AROC, …) are unreliable; do not use them.
- `Forecast_Category__s` does not reflect won/lost; do not use it.
- Usable dimensions for Phase 3: stage/status, `Amount`, owner name, created time, `Pipeline`, `Lead_Source` (77%), `Product_1`, `Discount_Amount` (50%), `Discount_Type` (30%), `Books_Quote_Status` (50%), company vs individual (`Account_Name` present, 20%; do not return company names), `Reason_For_Loss__s` (lost deals only). When a dimension is incomplete, tool output must say so.

## Commands

```bash
deno check supabase/functions/mcp/index.ts && npx supabase functions deploy mcp
deno check supabase/functions/sync-deals/index.ts && npx supabase functions deploy sync-deals
npx supabase db push
netlify deploy --prod --dir consent --site b578cc7d-1760-4ce3-8c1d-7f6341c717f2
curl -sS -X POST "https://uhwqdkinzofhvdmjumqa.supabase.co/functions/v1/sync-deals?mode=incremental" -H "x-cron-secret: $CRON_SECRET"
```

In non-interactive (agent) sessions, add `--yes` to `npx supabase functions deploy` and `npx supabase db push`, otherwise the confirmation prompt blocks the command.

The Supabase SQL Editor only shows the last statement's result; ask the user to run checks one at a time.

## Rules that must not be broken

### Authentication

- Keep `verify_jwt = false` for `mcp` and `sync-deals`. `mcp` serves its own `.well-known/oauth-protected-resource` publicly and returns its own `401` with `WWW-Authenticate: Bearer resource_metadata="…"`. `sync-deals` checks `x-cron-secret`.
- `verifyBearer` must keep all checks: JWKS signature, `issuer`, and presence of `client_id` and `sub`.
- The `resource` value in protected resource metadata must equal the MCP URL exactly.
- Return a bare `unauthorized` / `forbidden` to callers. Put reasons only in server logs.
- Never pass Grok's access token to Zoho or any other upstream service, and never expose Zoho tokens to clients.

### Secrets and logging

- Never commit secrets, tokens or `.env` files. Function secrets live in `supabase secrets`; pg_cron reads `cron_secret` and `sync_deals_url` from Vault.
- `CRON_SECRET` (function secret) and Vault `cron_secret` must hold the same value. Never generate a new value in only one place.
- Never log token values, refresh tokens or Zoho credentials. Logging claim names or error names is fine.

### Zoho

- Token scope is `ZohoCRM.modules.deals.READ` only. Do not widen it or call `Stage_History` without the user's approval (open decision, see README). Write access (Phase 5) must use a separate token.
- Do not sync or return free text (descriptions, notes) or personal data (DOB, phone, contact names, owner emails).
- Get Records returns at most 200 per page and needs `page_token` beyond 2,000; `fields` is required (max 50). Fields not visible to the integration account are silently omitted, not errors.
- `/Deals/actions/count` reports 7 more deals than Get Records and the UI. Do not use it as a completeness check; the full sync compares against the local active row count instead.
- Never weaken the full-sync safety guard: no deletion pass when fewer than 98% of locally active deals were fetched.

### Dependencies

- Pin every `npm:` and esm.sh import to an exact version published at least 14 days earlier. Never use ranges, bare major versions or `@latest`.
- `mcp-lite` has had no release since 2025-11. If a client fails the MCP handshake over protocol version, the fallback is the official `@modelcontextprotocol/sdk` in stateless Streamable HTTP mode.

### Consent page

- Build DOM with `textContent` / `createElement`, never `innerHTML` with server data. Client names come from dynamic client registration and are attacker-controlled.
- Accept both `redirect_url` and `redirect_to`, and redirect immediately if authorization details already contain a redirect.
- Keep the `authorization_id` query string intact through the Microsoft sign-in round trip.

### Tool design (Phase 3 onwards)

- Aggregations run in Postgres RPC functions with whitelisted parameters (enums), never model-written SQL.
- List tools return at most 50 rows and include `total_count`, `returned_count`, `truncated`; statistical tools include `data_as_of` (from `sync_state`) and coverage notes for incomplete dimensions.
- Tool descriptions are in English and state when to use and when not to use the tool.
- Tools are registered per request according to the caller's role.

### Ask the user before changing

- Any Supabase Auth setting: OAuth Server, Authorization Path (`/`), Redirect URLs, Site URL, providers, JWT keys.
- Deleting anything in Supabase → OAuth Apps.
- Revoking the legacy HS256 JWT key.
- Anything touching the Zoho refresh token, scopes, Self Client or `Stage_History`.
- Stage classification, especially `Stage 3 - Close`.
- Cron schedules or Vault secrets.
- Adding write capability of any kind.

## Conventions

- Code comments and tool descriptions in English.
- Keep Edge Functions stateless.
- Schema changes go in a new migration created with `npx supabase migration new <name>`; never edit an applied migration.
- After each change: `deno check`, deploy, then re-run the checks in README "Verifying the deployment".
