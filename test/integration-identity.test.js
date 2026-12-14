import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createApp } from '../src/app.js';

test('integration identity is authenticated, organization-bound and revoked with its client', async (t) => {
  let revoked = false;
  const key = 'identity-test-signing-key';
  const database = {
    async rpc(operation, args) {
      assert.equal(operation, 'negotiator_oauth_client');
      return revoked || args.p_client_id !== 'buyer-client' ? null : { org_id: 'organization-one', scope: 'buyer' };
    },
  };
  const app = createApp({
    database,
    documents: {},
    publicBaseUrl: 'https://api.example.test',
    oauthTokenSecret: key,
    bridgeToken: 'bridge-test-token',
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/v1/integration/identity`;
  const body = `na1.${Buffer.from(JSON.stringify({ clientId: 'buyer-client', exp: Math.floor(Date.now() / 1000) + 60, nonce: 'fixture' })).toString('base64url')}`;
  const token = `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
  assert.equal((await fetch(url)).status, 401);
  const result = await fetch(url + '?org_id=forged&scope=supplier', {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await result.json(), {
    org_id: 'organization-one',
    scope: 'buyer',
    client_id: 'buyer-client',
  });
  revoked = true;
  assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).status, 401);
});
