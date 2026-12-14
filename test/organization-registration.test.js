import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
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
  await supabase.query('update public.oauth_clients set disabled_at=now() where client_id=$1', [clients.buyer.client_id]);
  assert.equal((await register('buyer')).status, 409);
  assert.equal((await token(clients.buyer, 'buyer')).status, 401);
  assert.equal((await fetch(`${base}/v1/integration/identity`, { headers: { Authorization: `Bearer ${access.buyer}` } })).status, 401);
  assert.equal((await token(clients.supplier, 'supplier')).status, 200);
});
