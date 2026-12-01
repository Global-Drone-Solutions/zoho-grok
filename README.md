# zoho-grok

Internal MCP (Model Context Protocol) server that lets Global Drone Solutions staff query Zoho CRM **Deals** from Grok in natural language, with accurate statistics and without each person needing a Zoho licence.

Staff sign in with their company Microsoft account. The server knows who is calling on every request, reads Zoho through a single read-only integration account, and answers statistical questions from a copy of Deals in Supabase Postgres that is synced every 15 minutes. Totals are calculated by the database, not by the AI model.

## Status

| Phase | Scope | Status |
| --- | --- | --- |
| 0 | Sign-in chain: Microsoft → Supabase Auth (OAuth 2.1) → Grok → MCP server; `whoami` tool | **Done** |
| 1 | Sync Zoho Deals into Postgres every 15 minutes; record stage changes; data profiling | **Done** |
| 2 | Server framework: roles, rate limiting, audit log, email-domain check | Not started |
| 3 | Read tools: aggregates, trends, pipeline snapshot, search, live deal lookup | Not started |
| 4 | Accuracy and security testing, internal pilot | Not started |
| 5 | Manager-only write tools with human confirmation | Later |

Grok can connect and identify the caller, but the only tool is still `whoami`. Deals are synced and queryable in Postgres; the query tools arrive in Phase 3.

## How it works

```
Employee ──(company Microsoft login)──▶ Consent page (Netlify)
                                              │ approve
                                              ▼
Grok ◀──(access token, ES256 JWT)──── Supabase Auth (OAuth 2.1 server)
  │
  │ Bearer token
  ▼
MCP server (Edge Function `mcp`) ──▶ Postgres (deals copy)       ◀── sync-deals (Edge Function)
                                                                        ▲            │
                                                         pg_cron every 15 min       │ read-only
                                                                                     ▼
                                                                              Zoho CRM (AU)
```

Two identities are kept completely separate:

- **Employee identity**: Microsoft → Supabase → Grok → MCP server. Answers "who is asking".
- **Service identity**: `sync-deals` (and later `get_deal`) → Zoho, using a refresh token from a Zoho Self Client with scope `ZohoCRM.modules.deals.READ`. Employees never touch Zoho credentials, and Grok's token is never passed to Zoho.

### First connection from Grok

1. Grok calls the MCP URL without a token and gets `401` with a `WWW-Authenticate` header pointing to the protected resource metadata.
2. Grok reads that metadata, finds Supabase Auth as the authorization server, reads its metadata and registers itself (dynamic client registration).
3. Grok opens a browser to Supabase `/authorize` (with PKCE). Supabase redirects to the consent page, the employee signs in with Microsoft and clicks **Approve**.
4. Grok exchanges the one-time code (plus its PKCE verifier) for an access token and a refresh token.
5. Every MCP call carries `Authorization: Bearer <token>`. The server verifies the signature (JWKS), the issuer and the presence of `client_id`, then runs the tool as that user.

## Repository layout

```
zoho-grok/
├─ supabase/
│  ├─ config.toml                 # verify_jwt = false for `mcp` and `sync-deals`
│  ├─ migrations/                 # phase1_core (tables, trigger, functions, view), phase1_cron
│  └─ functions/
│     ├─ _shared/
│     │  ├─ auth.ts               # verifyBearer(): JWKS signature, issuer, client_id checks
│     │  ├─ db.ts                 # service-role Supabase client
│     │  └─ zoho.ts               # Zoho token cache (lease), zohoFetch(), field lists
│     ├─ mcp/
│     │  └─ index.ts              # Hono + mcp-lite; metadata endpoint, 401 handling, tools
│     └─ sync-deals/
│        └─ index.ts              # incremental / full / history sync modes
├─ consent/
│  └─ index.html                  # OAuth consent page (Microsoft sign-in + Approve)
└─ .vscode/settings.json          # enables the Deno extension for supabase/functions
```

## Infrastructure

| Component | Where | Notes |
| --- | --- | --- |
| Supabase project | `zoho-grok`, ref `uhwqdkinzofhvdmjumqa`, region `ap-southeast-2` (Sydney) | Edge Functions, Auth, Postgres, pg_cron, pg_net, Vault |
| MCP endpoint | `https://uhwqdkinzofhvdmjumqa.supabase.co/functions/v1/mcp` | Add this URL as a custom connector in Grok |
| Sync endpoint | `https://uhwqdkinzofhvdmjumqa.supabase.co/functions/v1/sync-deals?mode=…` | Requires header `x-cron-secret` |
| Protected resource metadata | `…/functions/v1/mcp/.well-known/oauth-protected-resource` | Served by `mcp/index.ts` |
| Authorization server metadata | `https://uhwqdkinzofhvdmjumqa.supabase.co/.well-known/oauth-authorization-server/auth/v1` | Served by Supabase |
| Consent page | `https://zoho-grok-consent.netlify.app` (Netlify site `zoho-grok-consent`, site ID `b578cc7d-1760-4ce3-8c1d-7f6341c717f2`) | Static HTML |
| Microsoft sign-in | Entra app registration `zoho-grok-login`, single tenant | Only `gdronesolutions.com` accounts can sign in |
| Zoho access | Zoho API Console Self Client, AU data centre | Scope `ZohoCRM.modules.deals.READ` only |

### Supabase Auth settings

- **Sign In / Providers**: Azure enabled with the tenant URL `https://login.microsoftonline.com/<tenant-id>`. Email provider disabled. "Allow new users to sign up" stays **on** (turning it off blocks first-time Microsoft sign-ins).
- **URL Configuration**: Site URL `https://zoho-grok-consent.netlify.app`; Redirect URLs include `https://zoho-grok-consent.netlify.app/**`.
- **OAuth Server** (beta): enabled; Authorization Path `/`; Allow Dynamic OAuth Apps on.
- **JWT Keys**: current signing key is ECC P-256 (ES256). The previous HS256 key is kept; do not revoke it without checking which API keys still depend on it.
- **OAuth Apps**: lists every registered client. Grok's client must not be deleted, or Grok users have to reconnect.

### Secrets

Edge Function secrets are set with `npx supabase secrets set` and listed (as digests only) with `npx supabase secrets list`. Never commit values.

| Name | Purpose |
| --- | --- |
| `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET` | Zoho Self Client |
| `ZOHO_REFRESH_TOKEN` | Read-only Zoho token |
| `ZOHO_ACCOUNTS_URL` | `https://accounts.zoho.com.au` |
| `ZOHO_API_DOMAIN` | `https://www.zohoapis.com.au` |
| `ZOHO_API_VERSION` | `v8` |
| `CRON_SECRET` | Shared secret checked by `sync-deals` |

Vault secrets (created once in the SQL Editor, never in a migration):

| Name | Purpose |
| --- | --- |
| `cron_secret` | Sent by pg_cron as `x-cron-secret`. **Must equal the `CRON_SECRET` function secret** |
| `sync_deals_url` | `https://uhwqdkinzofhvdmjumqa.supabase.co/functions/v1/sync-deals` |

`SUPABASE_URL` and the service role key are injected by the platform.

## Data sync (Phase 1)

### Modes and schedule

| Mode | Schedule (pg_cron, UTC) | What it does |
| --- | --- | --- |
| `incremental` | `*/15 * * * *` | Fetches deals modified since the last successful run (minus 2 minutes) and deals deleted since then |
| `full` | `0 18 * * *` (02:00 Perth) | Re-fetches every deal, then marks local deals that no longer exist in Zoho as deleted |
| `history` | Not scheduled | Option A only: fetches Zoho stage history for closed deals. Needs a wider Zoho scope (see Open decisions) |

The full sync skips the deletion pass and reports `partial_fetch_suspected` (status `warning`) if it fetched fewer than 98% of the locally active deals, so a partial fetch can never mass-delete data.

### Tables and views

| Object | Purpose |
| --- | --- |
| `deals` | Copy of Zoho Deals: common fields as columns, full record in `raw` (jsonb). Soft delete via `deleted_at` |
| `deal_stage_events` | Stage changes observed by the sync, written by the `deals_stage_change` trigger. Time is Zoho `Modified_Time` at the change |
| `deal_stage_history` | Zoho stage history (option A). Empty until enabled |
| `deal_milestones` (view) | `won_at`, `paid_at`, `lost_at` per deal, the earliest time from either source above |
| `sync_state` | Last run, status (`ok` / `warning` / `error`) and result per job |
| `zoho_token` | Cached Zoho access token with a refresh lease |

All tables have RLS enabled with no policies and are revoked from `anon` and `authenticated`; only the service role (Edge Functions) can read them.

### Business definitions (from data profiling, 3,221 deals)

| Topic | Definition |
| --- | --- |
| Current stages | Open: `Quoting`, `Quoted`, `Quote Accepted`. Won: `Invoiced (WON)`, `PAID (Closed)`. Lost: `Lost` |
| Legacy stages | `Stage 2 - Quotation` (open, 2025 only) and `Stage 3 - Close` (2023–2025, meaning unconfirmed). Reported separately as legacy |
| Revenue | `Amount` (equals the discounted price in 99.5% of deals that have one). Currency is AUD |
| Win date | `deal_milestones.won_at`, available only for changes after Phase 1 went live |
| Paid date (historical) | `Closing_Date` is filled for 100% of `PAID (Closed)` deals; its exact meaning is unconfirmed |
| Product / course | `Product_1`. Filled for 54% overall but 87% of 2026 deals. Course tick boxes (ReOC, RePL, …) are rarely ticked and are not used |
| Lead source | `Lead_Source`, filled for 77% of deals |
| Not used | `Forecast_Category__s` (does not match won/lost), course tick boxes, `Course_Location`, `Type`, `Account_Paid_Conf`, and fields filled for fewer than 1% of deals. They remain in `raw` |

### Synced fields

38 fields listed in `DEAL_FIELDS` in `supabase/functions/_shared/zoho.ts`. Free text (descriptions, notes) and personal data (date of birth, phone, contact name) are deliberately excluded. `Source`, `Medium_Category_Type`, `Deal_Amount` and `Products_Lookup` are not returned for the integration account and are not synced.

## Development

Prerequisites: Supabase CLI (via `npx supabase`), Deno, Netlify CLI, Node.js (for MCP Inspector).

```bash
# Type-check and deploy
deno check supabase/functions/mcp/index.ts && npx supabase functions deploy mcp
deno check supabase/functions/sync-deals/index.ts && npx supabase functions deploy sync-deals

# Apply database migrations
npx supabase db push

# Deploy the consent page
netlify deploy --prod --dir consent --site b578cc7d-1760-4ce3-8c1d-7f6341c717f2

# Trigger a sync manually (set CRON_SECRET from the password manager first)
curl -sS -X POST "https://uhwqdkinzofhvdmjumqa.supabase.co/functions/v1/sync-deals?mode=incremental" \
  -H "x-cron-secret: $CRON_SECRET"
```

Dependencies use `npm:` specifiers pinned to exact versions published at least two weeks earlier (currently `hono@4.13.17`, `mcp-lite@0.10.0`, `zod@4.6.7`, `jose@5.9.6`, `@supabase/supabase-js@2.119.0`). Deno's minimum dependency age policy rejects very new releases.

Editor red underlines on `npm:` imports or `Deno` mean the Deno extension is not active. Install `denoland.vscode-deno`, keep `.vscode/settings.json`, and reload the window. `deno check` is the source of truth.

The Supabase SQL Editor shows only the result of the last statement; run checks one at a time.

## Verifying the deployment

**Auth chain**

```bash
# Expect HTTP 401 and a www-authenticate header with resource_metadata
curl -sS -i -X POST https://uhwqdkinzofhvdmjumqa.supabase.co/functions/v1/mcp \
  -H "Content-Type: application/json" -d '{}'

# Expect authorization_servers = [".../auth/v1"]
curl -sS https://uhwqdkinzofhvdmjumqa.supabase.co/functions/v1/mcp/.well-known/oauth-protected-resource
```

End-to-end: run `npx @modelcontextprotocol/inspector`, add the MCP URL with Streamable HTTP transport and empty OAuth fields, connect, then run `whoami`.

**Sync**

```sql
-- Last run of each job: deals should be ok and recent
select job, last_status, last_run_at, last_result from sync_state;

-- Active deals (compare with "All Deals" total in the Zoho UI)
select count(*) from deals where deleted_at is null;

-- Recent HTTP calls made by pg_cron: expect 200
select status_code, content, created from net._http_response order by created desc limit 5;
```

## Operations

- **Staff leaving**: disabling a Microsoft account stops new sign-ins but does **not** revoke tokens Grok already holds. Also delete or ban the user in Supabase → Authentication → Users.
- **Microsoft client secret** expires 24 months after creation (expiry date: _fill in_). Rotate it in Entra and update the Azure provider in Supabase before it expires, or nobody can sign in.
- **Rotating `CRON_SECRET`**: update the function secret, the Vault `cron_secret` and the password manager together. A mismatch makes every scheduled sync return `403`.
- **Moving the Zoho refresh token** to another account: create a Self Client on that account, generate a new token, update `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET` and `ZOHO_REFRESH_TOKEN`, clear the cache with `update zoho_token set access_token = null, expires_at = null where id = 1;`, run a full sync and compare the count with Zoho, then revoke the old token.
- **Zoho licence terms**: confirm with Zoho that serving data to unlicensed staff through one integration account is permitted.
- **xAI data handling**: deal names contain customer names and are sent to Grok. Confirm xAI's enterprise data terms are acceptable.

### Open decisions

- **Historical win dates**: Zoho stage history needs the `ZohoCRM.modules.READ` scope, which widens the integration account's read access to all modules. Until management decides, option B is in place: stage changes are recorded from Phase 1 onwards only. To switch to option A, see "Switching to option A" below.
- **Questions for management**: Does `Stage 3 - Close` count as won? What does `Closing_Date` mean in the sales process? Are the ~775 `Invoiced (WON)` deals genuinely unpaid or not updated? Does "won revenue" mean invoiced or paid? Are historical monthly win trends needed?
- **Pending test**: the incremental deletion path will be verified once the test deal `ZZ TEST - zoho-grok` is deleted in Zoho by someone with delete permission.

### Switching to option A

1. Generate a new refresh token with the wider scope and set `ZOHO_REFRESH_TOKEN`.
2. Clear the token cache: `update zoho_token set access_token = null, expires_at = null where id = 1;`
3. Run `?mode=history` once and check `deal_stage_history`.
4. Schedule `sync-deals-history` every 5 minutes (same pattern as the other jobs, `mode=history`).
5. Update this README and CLAUDE.md. `deal_milestones` merges both sources, so queries do not change.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| After Microsoft sign-in the browser lands on `localhost:3000` | Return URL is not in Supabase Redirect URLs, so Supabase falls back to the Site URL |
| Consent page URL is two URLs joined together | Authorization Path must be a path (`/`), not a full URL |
| Browser ends on `/undefined` after Approve | Consent page read the wrong redirect field; the page accepts both `redirect_url` and `redirect_to` |
| Consent page stuck on "Loading…" | Script error; check the browser console and confirm the deployed version matches the repo |
| `whoami` returns `unauthorized` after a successful sign-in | Token rejected by `verifyBearer`; check function logs for the reason |
| Scheduled syncs return `403 forbidden` | Vault `cron_secret` differs from the `CRON_SECRET` function secret |
| `sync_state` shows `warning` with `partial_fetch_suspected` | A full sync fetched far fewer deals than are stored; the deletion pass was skipped. Re-run `?mode=full` and check Zoho API status |
| Zoho count (`/Deals/actions/count`) is 7 higher than synced deals | Known Zoho behaviour: the count API includes records that Get Records and the UI never show. The UI "All Deals" total matches the synced count. `zoho_count` is logged for reference only |
| Zoho API returns `OAUTH_SCOPE_MISMATCH` for `Stage_History` | Expected with the `deals.READ` scope; see Open decisions |
| `deno cache` says a version is blocked | Version is newer than the minimum dependency age; pick an older release |
