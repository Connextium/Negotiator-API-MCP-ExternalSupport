import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { embeddedSupabase } from '../test-support/embedded-postgres.js';

test('the Vercel entry point serves Quick bridge OAuth with Supabase configuration', { timeout: 10_000 }, async (t) => {
  const supabase = await embeddedSupabase('fixture-storage-key');
  t.after(() => supabase.close());
  const env = {
    PUBLIC_BASE_URL: 'https://negotiation.example.test',
    SUPABASE_URL: supabase.config.supabaseUrl,
    SUPABASE_SERVICE_ROLE_KEY: supabase.config.supabaseServiceKey,
    OAUTH_TOKEN_SECRET: 'o'.repeat(32),
    QUICK_BRIDGE_TOKEN: 'b'.repeat(32),
    WEBHOOK_SECRET: 'w'.repeat(32),
    CRON_SECRET: 'c'.repeat(32),
  };
  const previousEnv = process.env;
  const previousFetch = globalThis.fetch;
  let app;
  try {
    process.env = env;
    globalThis.fetch = supabase.request;
    ({ default: app } = await import('../index.js'));
  } finally {
    process.env = previousEnv;
    globalThis.fetch = previousFetch;
  }

  const server = app.listen(0, '127.0.0.1');
  const client = new Client({ name: 'bridge-oauth-startup-test', version: '1.0.0' });
  t.after(async () => {
    try {
      await client.close();
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  const discovery = await fetch(`${base}/.well-known/oauth-authorization-server`);
  assert.equal(discovery.status, 200);
  assert.equal((await discovery.json()).token_endpoint, `${env.PUBLIC_BASE_URL}/internal/oauth2/token`);

  function exchange(secret) {
    return fetch(`${base}/internal/oauth2/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: 'negotiation-bridge',
        client_secret: secret,
        scope: 'bridge',
        resource: `${env.PUBLIC_BASE_URL}/internal/mcp`,
      }),
    });
  }

  const unauthorized = await exchange('incorrect');
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).error, 'invalid_client');
  const issued = await exchange(env.QUICK_BRIDGE_TOKEN);
  assert.equal(issued.status, 200);
  const { access_token: token, token_type: tokenType, scope } = await issued.json();
  assert.equal(tokenType, 'Bearer');
  assert.equal(scope, 'bridge');

  await client.connect(new StreamableHTTPClientTransport(new URL('/internal/mcp', base), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name), [
    'get_pending_negotiations', 'register_flow_run', 'submit_negotiation_result',
  ]);
  const cron = await fetch(`${base}/internal/webhook-outbox`, {
    headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
  });
  assert.equal(cron.status, 200);
  assert.deepEqual(await cron.json(), { attempted: 0 });
});
