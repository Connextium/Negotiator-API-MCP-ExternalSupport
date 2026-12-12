# Connected application activation

No production credentials were supplied or created for this implementation. Set the values below in the Node host's secret/environment settings. Do not put credentials in the frontend, repository, chat or `VITE_*` variables.

## Google email sign-in

The gateway implements Supabase Auth with Google OAuth and a PKCE callback. Configure the chosen Supabase project's Google provider with a Google Cloud OAuth client. Configure the Google consent screen and authorized Google redirect using the Supabase callback URL shown in its provider settings. Add the app's exact callback, `https://YOUR-APP/api/auth/callback`, to Supabase's redirect allowlist.

Set:

| Variable                   | Value                                          |
| -------------------------- | ---------------------------------------------- |
| `APP_ORIGIN`               | Exact application HTTPS origin, without a path |
| `SUPABASE_URL`             | Chosen Auth project's URL                      |
| `SUPABASE_PUBLISHABLE_KEY` | Its publishable key; not a service-role key    |

The Google client secret belongs in Supabase provider settings. A successful Google login establishes identity only; it does not grant organization access. Register the verified Supabase user UUID in the explicit membership map. Do not grant roles by an unverified email suffix or a user-editable organization claim.

Example non-secret policy:

```json
{
  "REPLACE-WITH-VERIFIED-USER-UUID": [
    {
      "key": "acme-buyer",
      "org_id": "acme",
      "scope": "buyer",
      "name": "Acme Electronics"
    }
  ]
}
```

Store this as `WORKSPACE_MEMBERSHIPS_JSON`. For team administration, replace the environment allowlist with a durable membership repository and retain the same authorization boundary.

## Organization integration

Set `NEGOTIATOR_API_ORIGIN` to the deployed Negotiation API origin. Provision one OAuth integration credential per organization and role using the existing backend's provisioning process. Save credentials under the same membership key in `WORKSPACE_INTEGRATIONS_JSON`:

```json
{
  "acme-buyer": { "client_id": "SERVER-ONLY", "client_secret": "SERVER-ONLY" }
}
```

The gateway requests short-lived bearer tokens and checks role scope. Result reads also verify the returned buyer/supplier ID. Verify a buyer and supplier account against a non-production requisition before enabling real submissions. Check that the existing Quick bridge is running and that both principals can retrieve their own brief and the shared draft agreement.

## Advisor model

Set `ADVISOR_API_ORIGIN` to an HTTPS OpenAI-compatible API base such as `https://api.openai.com/v1`, `ADVISOR_API_KEY` to a server-only key and `ADVISOR_MODEL` to an available tool-calling model. The model must support Chat Completions function tools and `max_completion_tokens`. The user question, authorized tool results and requested document excerpts may be sent to that provider. Agree the provider, residency, retention and commercial data policy before connecting confidential procurement records.

This first implementation does not silently choose a paid model. If the model is unconfigured, chat returns a clear setup response and forms remain separate. Additional MCP agents use the [registry contract](AGENT_REGISTRY.md).

## Hosting and launch verification

Build the live frontend with sample mode disabled, run the Node gateway behind HTTPS, and keep `/api` on the same origin. Select the live hostname before configuring OAuth redirects. The existing showcase domain is not repointed automatically.

Validate Google login, logout and re-login; expired and revoked sessions; unauthorized users; separate buyer and supplier access; real result/document reads; explicit review actions and idempotent decision retries. Use an isolated test case and monitor the existing Quick bridge. Keep billing unavailable until the reserved ledger and Stripe work is complete.

Primary implementation references:

- [Supabase Google login](https://supabase.com/docs/guides/auth/social-sign-in/auth-google)
- [Supabase server-side clients](https://supabase.com/docs/guides/auth/server-side/creating-a-client)
- [Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
