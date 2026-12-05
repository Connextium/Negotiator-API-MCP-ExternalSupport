# Run 0 — Development API test

The test used the Supabase development database configured in `.env.dev` and the deployed API at `https://negotiator-api-support.vercel.app`.

## 1. Create buyer and supplier OAuth clients

Registered a buyer client for `SPCX` and a supplier client for `FTC`. These are the equivalent commands for a fresh run. Each command creates a new credential.

```sh
node --env-file=.env.dev scripts/create-client.js SPCX buyer
node --env-file=.env.dev scripts/create-client.js FTC supplier
```

**Passed.** Both clients obtained OAuth tokens with their assigned scopes and could list requisitions for their own organization. The credentials were saved in the local, Git-ignored `.env.dev.oauth-clients.json` file.

## 2. Log in as the SPCX buyer

Prepared `.env.dev.buyer` with `BUYER_ORG_ID`, `CLIENT_ID`, `CLIENT_SECRET`, and `API_ORIGIN`. Sent the OAuth client-credentials request with the `buyer` scope.

```sh
source .env.dev.buyer
curl --user "$CLIENT_ID:$CLIENT_SECRET" \
  --data 'grant_type=client_credentials&scope=buyer' \
  "$API_ORIGIN/oauth2/token"
```

**Passed.** The API issued a buyer bearer token with a 3,600-second lifetime. The token authenticated `GET /v1/requisitions?party_org_id=SPCX`, which returned HTTP 200. The token and its expiry were saved as `ACCESS_TOKEN` and `ACCESS_TOKEN_EXPIRES_AT` in the local, Git-ignored `.env.dev.buyer` file.

## 3. Submit the E-band requisition as SPCX

Submitted [requisition.json](requisition.json) using the SPCX buyer token.

```sh
source .env.dev.buyer
curl --request POST \
  --header "Authorization: Bearer $ACCESS_TOKEN" \
  --header 'Content-Type: application/json' \
  --data-binary @Specs/run0/requisition.json \
  "$API_ORIGIN/v1/requisitions"
```

**Passed.** The API returned HTTP 201 with status `SUBMITTED` and requisition ID `req_0c55e90e-efed-4d8d-ab01-1e802273d3e0`. A follow-up GET returned HTTP 200 and confirmed `AWAITING_SUPPLIER_QUOTE` for buyer `SPCX` and supplier `FTC`.

## 4. List requisitions as SPCX

```sh
source .env.dev.buyer
curl --silent --show-error --fail-with-body --get \
  --header "Authorization: Bearer $ACCESS_TOKEN" \
  --data-urlencode "party_org_id=$BUYER_ORG_ID" \
  "$API_ORIGIN/v1/requisitions"
```

**Passed.** The API returned HTTP 200 and listed one requisition for SPCX.

```json
{
  "requisitions": [
    {
      "requisition_id": "req_0c55e90e-efed-4d8d-ab01-1e802273d3e0",
      "status": "AWAITING_SUPPLIER_QUOTE",
      "buyer_org_id": "SPCX",
      "supplier_org_id": "FTC",
      "updated_at": "2026-12-05T06:49:41.723Z"
    }
  ]
}
```

## 5. List tools from an external MCP client

Connected MCP Inspector 2.18.0 to the deployed `/mcp` endpoint over Streamable HTTP with a fresh SPCX buyer token.

```sh
source .env.dev.buyer

ACCESS_TOKEN=$(curl -fsS --user "$CLIENT_ID:$CLIENT_SECRET" \
  --data 'grant_type=client_credentials&scope=buyer' \
  "$API_ORIGIN/oauth2/token" | jq -er '.access_token')

npx @modelcontextprotocol/inspector@2.18.0 --cli "$API_ORIGIN/mcp" \
  --transport http \
  --header "Authorization: Bearer $ACCESS_TOKEN" \
  --method tools/list
```

**Passed.** OAuth returned HTTP 200, and MCP Inspector exited with code 0. The `tools/list` response contained these four tools.

- `submit_requisition`
- `submit_supplier_quote`
- `get_negotiation_result`
- `submit_decision`

## 6. Get an FTC access token

Requested a fresh OAuth token for the `FTC` client with the `supplier` scope.

```sh
API_ORIGIN=https://negotiator-api-support.vercel.app
FTC_CLIENT_ID=$(jq -er '.supplier.client_id' .env.dev.oauth-clients.json)
FTC_CLIENT_SECRET=$(jq -er '.supplier.client_secret' .env.dev.oauth-clients.json)

FTC_ACCESS_TOKEN=$(curl -fsS --user "$FTC_CLIENT_ID:$FTC_CLIENT_SECRET" \
  --data 'grant_type=client_credentials&scope=supplier' \
  "$API_ORIGIN/oauth2/token" | jq -er '.access_token')
```

**Passed.** The token endpoint returned HTTP 200, token type `Bearer`, scope `supplier`, and a lifetime of 3,600 seconds. The token and its expiry were saved in the local, owner-only `.env.dev.supplier` file as `FTC_ACCESS_TOKEN` and `FTC_ACCESS_TOKEN_EXPIRES_AT`.

## 7. Submit the FTC supplier quote

Submitted the synthetic [supplier quote](supplier-quote.json) for the SPCX requisition. It covers two gateway transmit SSPAs and two gateway transceivers for a total of USD 26,400 before freight and taxes.

```sh
source .env.dev.supplier
REQUISITION_ID=req_0c55e90e-efed-4d8d-ab01-1e802273d3e0
curl --fail-with-body \
  --header "Authorization: Bearer $FTC_ACCESS_TOKEN" \
  --header 'Content-Type: application/json' \
  --data-binary @Specs/run0/supplier-quote.json \
  "$API_ORIGIN/v1/requisitions/$REQUISITION_ID/quote"
```

**Passed.** The quote submission returned HTTP 200 and moved the requisition from `AWAITING_SUPPLIER_QUOTE` to `QUEUED_FOR_NEGOTIATION`. A follow-up GET returned HTTP 200 and confirmed the queued status. A later database check confirmed that the stored mandate and opening quote match the saved payload exactly.

## 8. Check the negotiation queue as FTC

```sh
source .env.dev.supplier
curl -fsS --get "$API_ORIGIN/v1/requisitions" \
  --header "Authorization: Bearer $FTC_ACCESS_TOKEN" \
  --data-urlencode "party_org_id=$SUPPLIER_ORG_ID" \
  --data-urlencode 'status=QUEUED_FOR_NEGOTIATION'
```

**Passed.** The API returned HTTP 200 and listed one queued requisition visible to FTC.

```json
{
  "requisitions": [
    {
      "requisition_id": "req_0c55e90e-efed-4d8d-ab01-1e802273d3e0",
      "status": "QUEUED_FOR_NEGOTIATION",
      "buyer_org_id": "SPCX",
      "supplier_org_id": "FTC",
      "updated_at": "2026-12-05T07:47:47.427Z"
    }
  ]
}
```

## 9. Claim the queued requisition through the bridge

Verified that the run0 requisition was first in the dev queue, then sent one authenticated request to the bridge.

```sh
API_ORIGIN=https://negotiator-api-support.vercel.app
QUICK_BRIDGE_TOKEN=$(node --env-file=.env.dev -e 'process.stdout.write(process.env.QUICK_BRIDGE_TOKEN)')
(
  umask 077
  set -o noclobber
  curl -fsS --get "$API_ORIGIN/internal/pending-negotiations" \
    --header "Authorization: Bearer $QUICK_BRIDGE_TOKEN" \
    --data-urlencode 'limit=1' > .env.dev.bridge-claim.json
)
```

**Passed.** The bridge returned HTTP 200 with one claim for `req_0c55e90e-efed-4d8d-ab01-1e802273d3e0`. The payload included both mandates, the supplier opening quote, the item specification, the party names `SPCX` and `FTC`, and `max_rounds: 6`. A database check confirmed the stored claim token matched the response and the requisition moved to `NEGOTIATING`.

The complete response, including the claim token and private inputs, is in the local, owner-only `.env.dev.bridge-claim.json` file.

```
UPDATE public.requisitions
SET status = 'QUEUED_FOR_NEGOTIATION',
    claim_token = NULL,
    claimed_at = NULL
WHERE requisition_id = 'req_0c55e90e-efed-4d8d-ab01-1e802273d3e0'
  AND status = 'NEGOTIATING'
  AND claim_token = '<current_claim_token>'::uuid
RETURNING requisition_id, status;
```