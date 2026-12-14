# Negotiation API and MCP server

The service implements the [Negotiation API](Specs/negotiation_api_openapi_001.yaml) and the external side of the [Quick integration](Specs/Implementation%20Plan.md). Supabase stores requisitions, OAuth client records, decision idempotency keys, queued webhook deliveries, and private Word documents.

## Run the service

Use Node.js 22 or newer. The workspace `.env` is configured for the [agentic-negotiator-api Supabase project](https://supabase.com/dashboard/project/xnjiyoasaywcgrowommb), where [migration 20261204000100](supabase/migrations/20261204000100_negotiation.sql) is applied. In a fresh workspace, use [.env.example](.env.example) and apply that migration to the target Supabase project. Set `DATABASE_URL` to the PostgreSQL connection string from the Supabase Connect panel. Use a direct or session pooler connection and set `DATABASE_CA_FILE` to the downloaded certificate when needed. Generate independent random values of at least 32 bytes for the three application secrets. [Supabase database connection guide](https://supabase.com/docs/guides/database/connecting-to-postgres)

Set `SUPABASE_URL` and the server-only `SUPABASE_SERVICE_ROLE_KEY` from the same Supabase project for private document storage. The server also accepts `SUPABASE_SERVICE_KEY`, which supports `sb_secret_` keys and takes precedence when both variables are set. [Supabase API keys](https://supabase.com/docs/guides/api/api-keys)

```sh
npm ci
npm start
```

For external access, run this as a persistent Node.js process behind HTTPS and set `PUBLIC_BASE_URL` to the HTTPS origin. The process also delivers pending webhooks.

## Run on Vercel

The Vercel Express entry point is `index.js`. Set the server variables from `.env.dev` in the Vercel project. Use the hosted HTTPS origin for `PUBLIC_BASE_URL` and the contents of the PostgreSQL CA certificate for `DATABASE_CA_PEM`. The Vercel runtime manages the listening port. Keep the database URL, Storage key, and application secrets in Vercel's encrypted environment settings. To create an integration credential using the same development database, run `node --env-file=.env.dev scripts/create-client.js <org-id> <buyer|supplier>`.

The deployment attempts webhook delivery after Quick writes back a result and when its bridge polls again. Vercel's daily cron drains due retries during gaps in bridge traffic. Set `CRON_SECRET` to an independent random secret to authenticate that request. [Vercel Cron Job limits](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing)

Quick result write-backs to either Vercel-hosted bridge endpoint must fit within Vercel's 4.5 MB limit, including the base64-encoded documents. [Vercel Functions limits](https://vercel.com/docs/functions/limitations)

## REST and MCP clients

Issue one credential for each buyer or supplier integration. The command prints its secret once. Pass it to the partner through a secure channel.

```sh
npm run client:create -- buyer-org buyer
npm run client:create -- supplier-org supplier
```

Exchange the credential using HTTP Basic authentication and a form-encoded request.

```sh
curl --user "$CLIENT_ID:$CLIENT_SECRET" \
  --data 'grant_type=client_credentials&scope=buyer' \
  "$API_ORIGIN/oauth2/token"
```

Send the returned token as `Authorization: Bearer <token>` on `/v1/requisitions` and `/mcp` requests. Tokens expire after one hour. Setting `disabled_at` on the corresponding `oauth_clients` row immediately blocks that credential and its tokens.

- `GET /v1/integration/identity` returns the authenticated client’s `org_id`, `scope`, and `client_id`. Use it to verify a configured organization integration; it does not reveal credentials or requisition data. It uses the same bearer validation and immediate client-revocation checks as REST and MCP.
- `POST /v1/requisitions` acknowledges creation as `SUBMITTED`. The requisition is ready for a quote as soon as creation succeeds and reads as `AWAITING_SUPPLIER_QUOTE`.
- `GET /v1/requisitions?party_org_id=<org>` lists the caller’s requisitions and accepts an optional `status` filter. `GET /v1/requisitions/<id>` returns the result as it becomes available. A supplied `buyer_opening_ask` is visible to both parties. Private mandates are available only to the authenticated Quick bridge.
- `POST /v1/requisitions/<id>/quote` queues one attempt. `POST /v1/requisitions/<id>/decision` requires a UUID `Idempotency-Key`. A replay of the same decision returns the original response. Reusing a key with a different decision returns a conflict.
- Document links use the same partner bearer token. Each party can download its own brief and the shared agreement.
- The stateless Streamable HTTP endpoint at `/mcp` exposes `submit_requisition`, `submit_supplier_quote`, `get_negotiation_result`, and `submit_decision`. Configure the MCP client with the bearer token and renew it through `/oauth2/token`.

## Quick bridge

Give the Quick routine access to the published **Buyer–supplier negotiation with draft agreement** flow (`dcb4fb12-92ce-46fb-861f-552b68881560`) and one of the bridge connectors below. AWS documents a 15-minute minimum for native scheduled routines. The 1–2 minute cadence in the implementation plan requires a runner or trigger that supports it. [AWS Quick routines](https://docs.aws.amazon.com/quick/latest/userguide/working-with-routines.html)

### MCP connector

In Quick, open **Customize → Connectors → Create → Cloud connector → Model Context Protocol (MCP)**. Choose **Service authentication (Service-to-Service)** and set the following values. Quick discovers the `bridge` scope from the endpoint's metadata. [AWS Quick MCP integration](https://docs.aws.amazon.com/quick/latest/userguide/mcp-integration.html)

| Setting | Value |
| --- | --- |
| MCP server endpoint | `https://negotiator-api-support.vercel.app/internal/mcp` |
| Token URL | `https://negotiator-api-support.vercel.app/internal/oauth2/token` |
| Client ID | `negotiation-bridge` |
| Client secret | The configured `QUICK_BRIDGE_TOKEN` |

The [internal MCP tool definitions](Specs/mcp_bridge_tool_definitions_001.json) describe the arguments and responses.

1. Call `get_pending_negotiations` to claim up to `limit` queued items. The default is 10 and the maximum is 50. Retain each `requisition_id` and `claim_token` and pass the remaining item fields to the published flow. A response with `count: 0` ends the routine run.
2. Run the flow once for each claim. While its workspace is available, read or export the three generated Word documents. Send their base64-encoded contents in `documents`, together with `requisition_id`, `claim_token`, `run_status: "success"`, `outcome`, and `rounds_used`, to `submit_negotiation_result`. The optional workspace paths are metadata. The document bytes are required to persist the files. [AWS Quick flow outputs](https://docs.aws.amazon.com/quick/latest/userguide/downloading-output-quick-flows.html)
3. When the flow reports failure, call the same tool with `requisition_id`, `claim_token`, `run_status: "failed"`, and the error text when available. The API acknowledges the report and keeps the claim in `NEGOTIATING` for operator reconciliation. The diagnostic is recorded in the private `negotiation_failures` table. Retry a failed write-back with the same claim and payload.

Apply both Supabase migrations before using the bridge tools.

### REST connector

The [OpenAPI bridge connector definition](integration/quick-bridge.openapi.json) is available for Quick integrations that use REST. Replace its example server origin with the hosted API origin before importing. Configure its header key as `Authorization` with the value `Bearer <QUICK_BRIDGE_TOKEN>` in the connector's authentication settings.

1. Poll `GET /internal/pending-negotiations`. It claims one queued requisition by default, or up to ten with `?limit=10`, and returns `negotiations`. Each entry contains `requisition_id`, `claim_token`, and the flow’s `inputs`. Use the bridge credential on both internal endpoints.
2. Run the published flow once for each claim, passing `inputs` unchanged. Keep the claim token with the run output. Export the three `.docx` files before the flow workspace expires. Keep mandates, tokens, and private documents out of routine summaries.
3. Send `POST /internal/negotiation-completed` with the claim and the full result. Encode each file as base64, up to 6 MiB per file. Use the same claim and body if the write-back fails or the response is lost. The API stores the files in the private bucket before committing the result.

```json
{
  "requisition_id": "req_8f2a1c",
  "claim_token": "4b1f0f4b-86a6-4926-a82e-401109f4bc91",
  "outcome": "PRELIMINARY_AGREEMENT",
  "final_terms": "Agreed terms",
  "escalation_reason": null,
  "rounds_used": 2,
  "documents": {
    "buyer_brief": "<base64>",
    "supplier_brief": "<base64>",
    "draft_agreement": "<base64>"
  }
}
```

A claimed requisition stays `NEGOTIATING` if the runner loses the claim or cannot confirm the flow outcome. Check Quick run history before recovery. If a run completed, post its output using the existing claim. If Quick confirms the flow never started, an operator can return that specific requisition to `QUEUED_FOR_NEGOTIATION` and clear its claim token and timestamp. This preserves one flow execution per attempt.

## Webhooks

The buyer can register an HTTPS `callback_url` when opening a requisition. The API queues events only after persisting the result. The initial attempt delivers `negotiation.quote_received` followed by `negotiation.completed`. A linked attempt delivers `negotiation.renegotiation_started` followed by `negotiation.completed`. Failed deliveries retry with backoff, so receivers should deduplicate by `requisition_id` and `event`.

Provision the callback verifier with the buyer-specific signing key. Keep `WEBHOOK_SECRET` on the server.

```sh
node --env-file=.env.dev --input-type=module -e \
  'import { deriveWebhookSigningKey } from "./src/webhooks.js"; console.log(deriveWebhookSigningKey(process.env.WEBHOOK_SECRET, process.argv[1]))' \
  buyer-org
```

Decode the hex signing key to bytes. Verify HMAC-SHA256 over the exact UTF-8 request body with the final `,"signature":"…"` field removed and the closing brace preserved. Compare the lowercase hex digest with the `X-Signature` header and the body's `signature` using constant-time comparison.

## Test

By default, tests use an isolated embedded PostgreSQL database with both migrations applied. To validate against a separately managed test PostgreSQL database, set `TEST_DATABASE_URL`. The integration test starts the HTTP service, exercises the public and internal MCP tools, submits a simulated Quick completion, and uses in-memory document storage.

```sh
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:54322/postgres npm test
```
