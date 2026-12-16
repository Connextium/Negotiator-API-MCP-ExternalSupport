# Negotiation API and MCP server

The service implements the [Negotiation API](Specs/negotiation_api_openapi_001.yaml) and the external side of the [Quick integration](Specs/Implementation%20Plan.md). Supabase stores requisitions, OAuth client records, decision idempotency keys, queued webhook deliveries, and private Word documents.

## Run the service

Use Node.js 22 or newer and configure [.env.example](.env.example) for the target Supabase project. Enable its Data API and apply the [Supabase migrations](supabase/migrations) in order. The [Data API migration](supabase/migrations/20261213000100_negotiator_data_api.sql) installs the database functions used by the API, MCP tools, and webhook worker. [Supabase Data API documentation](https://supabase.com/docs/guides/api)

Set `SUPABASE_URL` and the server-only `SUPABASE_SERVICE_KEY` from the same project for database access and private document storage. `SUPABASE_SERVICE_KEY` accepts an `sb_secret_` key or the legacy service-role key. The server also accepts `SUPABASE_SERVICE_ROLE_KEY` when `SUPABASE_SERVICE_KEY` is unset. Generate independent random values of at least 32 bytes for the three application secrets. [Supabase API keys](https://supabase.com/docs/guides/api/api-keys)

```sh
npm ci
npm start
```

For external access, run this as a persistent Node.js process behind HTTPS and set `PUBLIC_BASE_URL` to the HTTPS origin. The process also delivers pending webhooks.

## Run on Vercel

The Vercel Express entry point is `index.js`. Set the server variables in the Vercel project and use the hosted HTTPS origin for `PUBLIC_BASE_URL`. The Vercel runtime manages the listening port. Keep the Supabase server key and the application secrets in Vercel's encrypted environment settings. To create an integration credential for the project configured in `.env.dev`, run `node --env-file=.env.dev scripts/create-client.js <org-id> <buyer|supplier>`.

The deployment attempts webhook delivery after Quick writes back a result and when its bridge polls again. Vercel's daily cron drains due retries during gaps in bridge traffic. Set `CRON_SECRET` to an independent random secret to authenticate that request. [Vercel Cron Job limits](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing)

Quick result write-backs to either Vercel-hosted bridge endpoint must fit within Vercel's 4.5 MB limit, including the base64-encoded documents. [Vercel Functions limits](https://vercel.com/docs/functions/limitations)

## Organization and role registration

The trusted Work Companion gateway can call `POST /v1/organizations/register` with `Authorization: Bearer <ORGANIZATION_REGISTRATION_TOKEN>`. Configure a separate random token of at least 32 bytes in the backend; set that same value as `NEGOTIATOR_REGISTRATION_TOKEN` on the Companion. This credential is server-only and cannot be used as a procurement or Quick bridge access token. The route returns 503 when provisioning is unconfigured.

Apply `20261215000100_organization_registration_environments.sql` after the preceding migrations and before deploying the backend. The Companion sends `org_id`, `org_code`, `name`, `scope` (`buyer` or `supplier`), `environment` (`production` or `staging`), and a durable UUID `request_id`. Organization codes are unique within each environment. Each organization, environment, and role has its own OAuth2 client and receipt.

A successful response includes the organization, role, client ID, and client secret, and echoes the environment when supplied. The response uses `Cache-Control: no-store`. The Companion seals the secret on the server and saves the request ID before calling the backend. Retrying the same receipt in the same environment recovers the existing client. The first retry of a legacy receipt with an explicit environment associates that client with the environment. A conflicting code, duplicate role registration in the selected environment, or revoked client returns 409. Keep the original `OAUTH_TOKEN_SECRET` available to recover pending registrations. Secret recovery derives the original secret from that key and the receipt, then verifies it against the stored hash.

REST and MCP authorize requests by organization UUID and role. Staging and production clients for the same organization and role share access to that organization's requisitions when both connections use the same Negotiator database.

The registration API does not expose or invoke the internal Quick bridge. Existing operator-created role credentials remain supported by the script below.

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
- `GET /v1/requisitions?party_org_id=<org>` lists the caller’s requisitions and accepts an optional `status` filter. `GET /v1/requisitions/<id>` and the partner MCP tool `get_negotiation_result` return the current status and available result. These reads include `flow_run_id`, `flow_run_registered_at`, and `run_state` for the current claim. A supplied `buyer_opening_ask` is visible to both parties. Private mandates are available only to the authenticated Quick bridge.
- `POST /v1/requisitions/<id>/quote` queues one attempt. `POST /v1/requisitions/<id>/decision` requires a UUID `Idempotency-Key`. A replay of the same decision returns the original response. Reusing a key with a different decision returns a conflict.
- `POST /v1/requisitions/<id>/close` lets either party close an unfinished negotiation in Companion. The response reports `CLOSED` and `closed_from_status`, and any existing run can still record its result on that requisition. `POST /v1/requisitions/<id>/restart` starts one new requisition using the saved mandates and opening quote. The new requisition starts with an empty run ID, queued when a supplier quote exists or awaiting a quote otherwise. A repeated restart returns the same new requisition ID. Apply the [close negotiation migration](supabase/migrations/20261215000200_close_negotiation.sql) before deploying the endpoints.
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
2. Start a fresh execution for each claim, including each new negotiation attempt. Take the run ID from the response to that start call and register it with `requisition_id`, `claim_token`, and `flow_run_id`. You can also send Quick's `started_at` as an ISO 8601 timestamp with a timezone. Repeating the same registration preserves its timestamp. A different run ID for an existing binding or a run ID already bound to another claim returns `RUN_ID_CONFLICT`.
3. While the successful run's workspace is available, read or export all three Word documents. Send their base64-encoded contents in `documents` to `submit_negotiation_result` with `requisition_id`, `claim_token`, `flow_run_id`, `run_status: "success"`, `outcome`, and `rounds_used`. The optional workspace paths are metadata. The document bytes are required to persist the files. [AWS Quick flow outputs](https://docs.aws.amazon.com/quick/latest/userguide/downloading-output-quick-flows.html)
4. When the flow reports failure, call the same tool with `requisition_id`, `claim_token`, `flow_run_id`, `run_status: "failed"`, and the error text when available. The diagnostic is recorded in the private `negotiation_failures` table. Retry a failed write-back with the same claim and payload.

`run_state` is `CLAIMED` after claiming, `RUNNING` after registration, and `SUCCEEDED` or `FAILED` once the result is recorded. A failed result keeps the requisition status at `NEGOTIATING` for operator reconciliation. A result can supply the flow run ID for the first time, and existing clients can omit the field. Claims have no automatic expiry. A manual requeue preserves the prior run in `negotiation_flow_runs` and gives the next claim its own binding.

Apply the [flow run migration](supabase/migrations/20261214000500_negotiator_flow_runs.sql) and the [run ID reuse migration](supabase/migrations/20261215000300_prevent_flow_run_reuse.sql) before deploying the backend changes. Refresh the Quick connector's tool list to pick up the bridge's registration and result instructions.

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

Companion closure removes unclaimed work from the queue. A claimed run can still register its run ID and write its result and documents to the original requisition, which continues to display `CLOSED`.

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

The integration tests use an isolated embedded PostgreSQL database with the Supabase migrations applied. They exercise the Data API client, the public and internal MCP tools, and Quick write-back with in-memory document storage.

```sh
npm test
```
