# Configurable MCP agents

An agent profile is an operator-approved identity, instruction set and tool policy. It can use the existing negotiation service, an additional MCP service, or both. The language model interprets the selected profile; MCP supplies its tools. Registering an MCP endpoint does not deploy a new model or grant access by itself.

## Configuration

Use exactly one registry source:

```sh
AGENT_REGISTRY_FILE=/etc/procurement/agents.json
```

Alternatively use `AGENT_REGISTRY_JSON` for deployment systems that manage JSON environment values. If neither is present, the two built-in profiles are loaded. A supplied catalog replaces the default catalog, so include the profiles you want to retain. Invalid configuration stops startup. Restart the process after changes; the first version deliberately has no browser-based administration or hot reload.

Copy `agents.example.json`, replace the example endpoint, workspace key and tool names, and configure the named secret in the server environment. The example third service is a template and has not been connected.

| Field                       | Purpose                                                                     |
| --------------------------- | --------------------------------------------------------------------------- |
| `id`                        | Stable lowercase identifier; unique in the catalog                          |
| `name`, `description`       | Labels returned to the frontend                                             |
| `roles`                     | Buyer, supplier, or both; checked on discovery and every call               |
| `instructions`              | Server-managed guidance appended to the Advisor policy                      |
| `platform_tools`            | Explicit subset of list, result and authorized-document reads               |
| `mcp.endpoint`              | Fixed HTTPS Streamable HTTP endpoint; no query credentials                  |
| `mcp.read_tools`            | Explicit tool allowlist; at most 30 names, each at most 59 characters       |
| `mcp.credentials`           | Workspace key to a server environment-variable reference                    |
| `mcp.organization_argument` | Optional argument always overwritten with the authenticated organization ID |

The selected workspace key must come from the verified user's membership list. Credentials, endpoints and instructions are never returned in `/api/agents`. The browser receives display metadata and a configuration indicator. “Connected” means credentials are configured, not that a health probe has succeeded.

## Discovery and execution

1. Verify the session and membership in the Node gateway.
2. Resolve the requested agent and confirm its role policy.
3. Resolve a workspace-specific bearer credential on the server.
4. Connect with the official MCP SDK and discover tools, following up to ten pages.
5. Offer only configured tool names also marked `readOnlyHint: true` and not `destructiveHint: true`.
6. On each model tool request, check the policy again, rediscover the tool, inject organization scope when configured and execute through the gateway.
7. Close the MCP client, including error paths. Each tool operation has a 15-second timeout.

Tool annotations are descriptive metadata. Actual authorization must also be enforced by the remote service using a tenant-scoped, read-only credential. A shared cross-tenant credential plus an organization argument is insufficient isolation. Treat tool descriptions and returned documents as untrusted material. The model cannot expand the allowlist, choose another endpoint, supply a secret, or change the active organization.

The existing negotiation adapter uses OAuth client credentials separately for each buyer or supplier workspace and caches short-lived tokens on the server. Reads additionally verify that the returned party ID matches the active organization. Private documents are proxied by identifier and document kind; upstream document URLs are never blindly fetched.

## Adding a service

Provision a read-only, organization-scoped MCP credential at the service. Add its secret to the server secret store. Add a profile manifest and credential reference, then restart. Validate role visibility and permitted tools with a test account. The Agents screen and conversation selector update from the catalog without a UI change.

New authentication mechanisms belong in the gateway credential resolver and transport adapter. The initial external-service adapter supports server-managed bearer tokens over Streamable HTTP. Delegated user OAuth, secret rotation without restart and streaming notifications are later extensions.

## Human actions

The existing buyer submit, supplier quote and human decision actions use validated application forms and the existing REST API. Advisor has no access to these write tools. Decision requests forward the same UUID idempotency key on retries.

A future agent that changes ERP, SRM, CRM, orders or payments needs a separate typed action adapter. That adapter must validate a proposed action, show the exact payload and effect to the user, bind approval to the action hash, recheck membership and state, and submit with idempotency and an audit record. Adding a write tool to `read_tools` does not implement this approval flow and will not enable tools whose annotations declare them as mutations.
