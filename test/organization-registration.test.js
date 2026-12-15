import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { createDatabase } from '../src/db.js';
import { embeddedSupabase } from '../test-support/embedded-postgres.js';

test('organization registers once with distinct retry-safe Buyer and Supplier clients', async (t) => {
  const supabase = await embeddedSupabase();
  t.after(() => supabase.close());
  const database = createDatabase(supabase.config, supabase.request);
  const registrationToken = 'trusted-companion-registration-token-32-bytes';
  const app = createApp({ database, documents: {}, publicBaseUrl: 'https://api.example.com',
    oauthTokenSecret: 'test-oauth-signing-key-at-least-32-bytes',
    bridgeToken: 'internal-test-bridge-token', organizationRegistrationToken: registrationToken });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const org = randomUUID(), receipt = { buyer: randomUUID(), supplier: randomUUID() };
  const register = (scope, overrides = {}, auth = registrationToken) => fetch(`${base}/v1/organizations/register`, {
    method: 'POST', headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ org_id: org, org_code: 'ACME-TEST', name: 'Acme', request_id: receipt[scope] ?? randomUUID(), scope, ...overrides }),
  });
  assert.equal((await register('buyer', {}, 'wrong')).status, 401);
  assert.equal((await register('buyer supplier')).status, 400);
  assert.equal((await register('buyer', { client_id: 'forged' })).status, 400);
  assert.equal((await register('buyer', { environment: 'preview' })).status, 400);
  const clients = {};
  for (const scope of ['buyer', 'supplier']) {
    const response = await register(scope);
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    clients[scope] = await response.json();
    assert.equal(clients[scope].scope, scope);
    assert.equal(clients[scope].org_id, org);
    assert.deepEqual(await (await register(scope)).json(), clients[scope]);
    assert.equal((await register(scope, { request_id: randomUUID() })).status, 409);
    assert.equal((await register(scope, { org_code: 'CHANGED' })).status, 409);
  }
  assert.notEqual(clients.buyer.client_id, clients.supplier.client_id);
  assert.notEqual(clients.buyer.client_secret, clients.supplier.client_secret);
  assert.equal((await register('buyer', { org_id: randomUUID() })).status, 409);
  const { rows: [counts] } = await supabase.query(`select
    (select count(*)::integer from public.negotiator_organizations) as organizations,
    (select count(*)::integer from public.negotiator_organization_clients) as clients`);
  assert.deepEqual(counts, { organizations: 1, clients: 2 });

  const newClients = {};
  await t.test('role receipts can be recovered and independently registered in the other environment', async () => {
    for (const [scope, originalEnvironment, newEnvironment] of [
      ['buyer', 'production', 'staging'],
      ['supplier', 'staging', 'production'],
    ]) {
      const recovered = await register(scope, { environment: originalEnvironment });
      assert.equal(recovered.status, 201);
      assert.deepEqual(await recovered.json(), { ...clients[scope], environment: originalEnvironment });
      assert.deepEqual(await (await register(scope)).json(), clients[scope]);
      assert.equal((await register(scope, { environment: newEnvironment })).status, 409);
      assert.equal((await register(scope, { request_id: randomUUID() })).status, 409);

      const input = { environment: newEnvironment, request_id: randomUUID() };
      const response = await register(scope, input);
      assert.equal(response.status, 201);
      const client = await response.json();
      newClients[scope] = client;
      assert.equal(client.environment, newEnvironment);
      assert.equal(client.scope, scope);
      assert.equal(client.org_id, org);
      assert.notEqual(client.client_id, clients[scope].client_id);
      assert.notEqual(client.client_secret, clients[scope].client_secret);
      assert.deepEqual(await (await register(scope, input)).json(), client);
      assert.equal((await register(scope, { ...input, request_id: randomUUID() })).status, 409);
    }
    const { rows } = await supabase.query(`select environment, scope
      from public.negotiator_organization_clients where org_id = $1 order by environment, scope`, [org]);
    assert.deepEqual(rows, [
      { environment: 'production', scope: 'buyer' },
      { environment: 'production', scope: 'supplier' },
      { environment: 'staging', scope: 'buyer' },
      { environment: 'staging', scope: 'supplier' },
    ]);
  });

  let otherBuyer;
  await t.test('the same code can identify different organizations across environments', async () => {
    const orgCode = 'SHARED-CODE';
    const registrations = ['production', 'staging'].map((environment) => ({
      environment, org_id: randomUUID(), org_code: orgCode, request_id: randomUUID(),
    }));
    const responses = await Promise.all(registrations.map((input) => register('buyer', input)));
    for (const [index, response] of responses.entries()) {
      const input = registrations[index];
      assert.equal(response.status, 201);
      const client = await response.json();
      if (input.environment === 'production') otherBuyer = client;
      assert.equal(client.org_id, input.org_id);
      assert.equal(client.environment, input.environment);
      assert.equal((await register('supplier', { ...input, org_id: randomUUID(), request_id: randomUUID() })).status, 409);
      assert.equal((await register('supplier', { ...input, org_code: 'OTHER-CODE', request_id: randomUUID() })).status, 409);
    }
  });

  const token = (client, scope) => fetch(`${base}/oauth2/token`, {
    method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}` },
    body: new URLSearchParams({ grant_type: 'client_credentials', scope }),
  });
  const access = {};
  for (const scope of ['buyer', 'supplier']) {
    const own = await token(clients[scope], scope);
    assert.equal(own.status, 200);
    access[scope] = (await own.json()).access_token;
    assert.equal((await token(clients[scope], scope === 'buyer' ? 'supplier' : 'buyer')).status, 400);
    const both = await token(clients[scope], 'buyer supplier');
    assert.equal(both.status, 400);
    assert.equal((await both.json()).error, 'invalid_scope');
    const who = await fetch(`${base}/v1/integration/identity`, { headers: { Authorization: `Bearer ${access[scope]}` } });
    assert.deepEqual(await who.json(), { org_id: org, scope, client_id: clients[scope].client_id });
  }

  await t.test('both environments authorize the same requisitions for the organization and role', async () => {
    async function accessToken(client) {
      const response = await token(client, client.scope);
      assert.equal(response.status, 200);
      return (await response.json()).access_token;
    }
    async function submit(buyerToken, buyerOrg, supplierOrg) {
      const response = await fetch(`${base}/v1/requisitions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${buyerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ buyer_org_id: buyerOrg, supplier_org_id: supplierOrg, buyer_mandate: 'Fixture mandate' }),
      });
      assert.equal(response.status, 201);
      return (await response.json()).requisition_id;
    }
    const requisitionIds = {
      buyer: await submit(access.buyer, org, otherBuyer.org_id),
      supplier: await submit(await accessToken(otherBuyer), otherBuyer.org_id, org),
    };
    for (const scope of ['buyer', 'supplier']) {
      for (const credential of [access[scope], await accessToken(newClients[scope])]) {
        const response = await fetch(`${base}/v1/requisitions?party_org_id=${org}`, {
          headers: { Authorization: `Bearer ${credential}` },
        });
        assert.equal(response.status, 200);
        const list = await response.json();
        assert.deepEqual(list.requisitions.map((record) => record.requisition_id), [requisitionIds[scope]]);

        const mcp = new Client({ name: 'registration-test', version: '1.0.0' });
        try {
          await mcp.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), {
            requestInit: { headers: { Authorization: `Bearer ${credential}` } },
          }));
          const result = await mcp.callTool({
            name: 'get_negotiation_result', arguments: { requisition_id: requisitionIds[scope] },
          });
          assert.equal(result.structuredContent?.requisition_id, requisitionIds[scope], JSON.stringify(result));
        } finally {
          await mcp.close();
        }
      }
    }
  });

  await supabase.query('update public.oauth_clients set disabled_at=now() where client_id=$1', [clients.buyer.client_id]);
  assert.equal((await register('buyer')).status, 409);
  assert.equal((await token(clients.buyer, 'buyer')).status, 401);
  assert.equal((await fetch(`${base}/v1/integration/identity`, { headers: { Authorization: `Bearer ${access.buyer}` } })).status, 401);
  assert.equal((await token(clients.supplier, 'supplier')).status, 200);
  assert.equal((await token(newClients.buyer, 'buyer')).status, 200);
});
