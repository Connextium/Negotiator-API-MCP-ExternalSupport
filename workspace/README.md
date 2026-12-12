# Procurement Lead AI workspace

A React application and same-origin Node.js gateway for the existing Negotiation API and MCP service. The interface supports buyer and supplier workspaces, AI conversation, a right-side Advisor, requisitions, generated documents and an extensible agent catalog. The existing negotiation API and Quick bridge are unchanged.

The review edition uses clearly labeled synthetic cases in browser storage. Google login, AI inference, organization integration and billing are never simulated as live connections.

## Run the connected application

Use Node.js 22 or newer. Run these commands from this directory:

```sh
npm ci
cp .env.example .env
npm run build
npm start
```

The app serves at `http://localhost:3100`. Configure the server variables described in [activation requirements](docs/ACTIVATION.md) to enable Google sign-in and real organization access. Without them, the app remains signed out and protected endpoints fail closed. The sign-in screen offers a separate sample workspace.

For frontend development, run the Node server and Vite in separate terminals. Set `APP_ORIGIN=http://localhost:5173` before starting the Node server; open Vite's URL. Vite proxies `/api` to port 3100. The browser origin must exactly match `APP_ORIGIN` for mutations.

```sh
npm start
# In a second terminal:
npm run dev
```

Build a static, sample-only review edition:

```sh
VITE_SAMPLE_MODE=true npm run build
```

This static edition cannot connect to real users, models or requisitions. For live use, build with `VITE_SAMPLE_MODE=false` and deploy the Node gateway together with `dist/` behind HTTPS. Do not point a live frontend at a static host without the gateway routes.

## Add an agent

Set `AGENT_REGISTRY_FILE` to an operator-owned JSON file, or set `AGENT_REGISTRY_JSON`. The [example catalog](agents.example.json) contains the built-in profiles and one additional MCP agent. Put credentials in server environment variables, grant them per workspace, and restart the server. The UI reads `/api/agents`; adding an approved read-only MCP service does not require editing frontend code.

See [agent configuration](docs/AGENT_REGISTRY.md) for the manifest contract, discovery rules and extension boundaries.

## Validate

```sh
npm test
npm run build
npm run format:check
```

Tests cover verified membership, cross-origin writes, principal-specific documents, token handling, decision idempotency forwarding, MCP interoperability, registry policies, document size limits and attempts to invoke unapproved model tools. They use local servers and fixtures, without production credentials or a database. The original service's database integration tests remain separate.

## Design and next steps

- [Architecture and API mapping](docs/ARCHITECTURE.md)
- [Google, organization and model activation](docs/ACTIVATION.md)
- [Reserved billing task and launch requirements](docs/RESERVED_TASKS.md)

The visual direction takes inspiration from the requested CleanOS reference: a floating sidebar, neutral surfaces, generous space and restrained type. The interface and product content are original. The older showcase remains an analytics reference.
