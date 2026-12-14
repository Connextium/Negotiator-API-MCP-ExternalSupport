import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { hashClientSecret } from '../src/auth.js';
import { createDatabase } from '../src/db.js';
import { drainWebhookOutbox } from '../src/webhooks.js';
import { embeddedSupabase } from '../test-support/embedded-postgres.js';

test('OAuth, REST, MCP, bridge completion, private documents, and human decisions', {
  timeout: 30_000,
}, async (t) => {
  const supabase = await embeddedSupabase();
  const database = createDatabase(supabase.config, supabase.request);
  t.after(() => supabase.close());
  const fixture = randomUUID();
  const buyer = `buyer-${fixture}`;
  const supplier = `supplier-${fixture}`;
  const outsider = `outsider-${fixture}`;
  const secret = 'integration-test-client-secret';
  const bridgeToken = 'integration-test-bridge-token';
  const cronSecret = 'integration-test-cron-secret';
  const webhookSecret = 'integration-test-webhook-secret';
  let scheduledWebhooks = 0;
  let onUpload;
  const delivered = [];
  const files = new Map();
  const documents = {
    async upload(path, bytes) {
      await onUpload?.();
      files.set(path, bytes);
    },
    async download(path) {
      return new Response(files.get(path));
    },
  };
  const app = createApp({
    database, documents, bridgeToken, oauthTokenSecret: 'integration-test-oauth-signing-key',
    publicBaseUrl: 'https://negotiation.example.test',
    cronSecret,
    scheduleWebhooks: () => { scheduledWebhooks += 1; },
    drainWebhooks: () => drainWebhookOutbox({
      database, webhookSecret, deliver: async (event) => { delivered.push(event); },
    }),
  });
  const server = app.listen(0, '127.0.0.1');
  let client;
  t.after(async () => {
    await client?.close();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const secretHash = await hashClientSecret(secret);
  for (const [id, scope] of [[buyer, 'buyer'], [supplier, 'supplier'], [outsider, 'supplier']]) {
    await database.rpc('negotiator_create_oauth_client', {
      p_client_id: id, p_org_id: id, p_scope: scope, p_secret_hash: secretHash,
    });
  }
  const { rows: [grants] } = await supabase.query(`
    select count(*)::integer as functions, bool_and(
      has_function_privilege('service_role', oid, 'execute')
      and not has_function_privilege('anon', oid, 'execute')
      and not has_function_privilege('authenticated', oid, 'execute')
    ) as private from pg_proc where proname like 'negotiator_%'
  `);
  assert.deepEqual(grants, { functions: 13, private: true });

  async function call(path, { method, token, body, key } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body) headers['content-type'] = 'application/json';
    if (key) headers['idempotency-key'] = key;
    return fetch(new URL(path, base), { method, headers, body: body && JSON.stringify(body) });
  }

  async function tokenFor(org, scope, password = secret) {
    return fetch(`${base}/oauth2/token`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`${org}:${password}`).toString('base64')}` },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope }),
    });
  }

  assert.equal((await call('/v1/requisitions')).status, 401);
  assert.equal((await call('/internal/webhook-outbox', { token: bridgeToken })).status, 401);
  assert.deepEqual(
    await (await call('/internal/webhook-outbox', { token: cronSecret })).json(),
    { attempted: 0 },
  );
  assert.equal((await tokenFor(buyer, 'buyer', 'incorrect')).status, 401);
  assert.equal((await tokenFor(buyer, 'supplier')).status, 400);
  const buyerToken = (await (await tokenFor(buyer, 'buyer')).json()).access_token;
  const supplierToken = (await (await tokenFor(supplier, 'supplier')).json()).access_token;
  const outsiderToken = (await (await tokenFor(outsider, 'supplier')).json()).access_token;
  assert.ok(buyerToken && supplierToken && outsiderToken);
  assert.deepEqual(await (await call('/v1/integration/identity', { token: buyerToken })).json(), {org_id: buyer, scope: 'buyer', client_id: buyer});
  assert.deepEqual(await (await call('/v1/integration/identity', { token: supplierToken })).json(), {org_id: supplier, scope: 'supplier', client_id: supplier});

  const mandate = '  Buyer private\nterms  ';
  const input = {
    buyer_org_id: buyer, supplier_org_id: supplier, buyer_mandate: mandate,
    buyer_opening_ask: 'Shared opening ask',
    agreement_start_date: '2027-01-01', callback_url: 'https://partner.example.test/events',
  };
  const forbiddenCreate = await call('/v1/requisitions', { method: 'POST', token: supplierToken, body: input });
  assert.equal(forbiddenCreate.status, 403);
  assert.equal(forbiddenCreate.headers.get('www-authenticate'), 'Bearer error="insufficient_scope", scope="buyer"');
  const forbiddenCreateBody = await forbiddenCreate.json();
  const create = await call('/v1/requisitions', { method: 'POST', token: buyerToken, body: input });
  assert.equal(create.status, 201);
  const submitted = await create.json();
  assert.equal(submitted.status, 'SUBMITTED');
  const path = `/v1/requisitions/${submitted.requisition_id}`;
  const listPath = `/v1/requisitions?party_org_id=${supplier}&status=AWAITING_SUPPLIER_QUOTE`;
  assert.equal((await call(listPath, { token: outsiderToken })).status, 403);
  assert.equal((await call(path, { token: outsiderToken })).status, 404);
  const list = await (await call(listPath, { token: supplierToken })).json();
  assert.deepEqual(list.requisitions.map(({ requisition_id }) => requisition_id), [submitted.requisition_id]);
  const waiting = await (await call(path, { token: supplierToken })).json();
  assert.equal(waiting.buyer_opening_ask, input.buyer_opening_ask);

  client = new Client({ name: 'integration-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', base), {
    requestInit: { headers: { Authorization: `Bearer ${supplierToken}` } },
  });
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), [
    'submit_requisition', 'submit_supplier_quote', 'get_negotiation_result', 'submit_decision',
  ]);
  const forbiddenMcpCreate = await client.callTool({ name: 'submit_requisition', arguments: input });
  assert.equal(forbiddenMcpCreate.isError, true);
  assert.deepEqual(JSON.parse(forbiddenMcpCreate.content[0].text), forbiddenCreateBody);
  const quote = {
    requisition_id: submitted.requisition_id, supplier_mandate: 'Supplier private terms',
    supplier_opening_quote: 'Shared opening quote', supplier_signatory: 'Supplier signer',
  };
  const quoteResult = await client.callTool({ name: 'submit_supplier_quote', arguments: quote });
  assert.equal(quoteResult.structuredContent?.status, 'QUEUED_FOR_NEGOTIATION', JSON.stringify(quoteResult));
  assert.equal((await client.callTool({ name: 'submit_supplier_quote', arguments: quote })).isError, true);

  const pending = '/internal/pending-negotiations';
  assert.equal((await call(pending, { token: buyerToken })).status, 401);
  assert.equal((await call(pending, { method: 'HEAD', token: bridgeToken })).status, 405);
  const claim = (await (await call(pending, { token: bridgeToken })).json()).negotiations[0];
  assert.equal(claim.requisition_id, submitted.requisition_id);
  assert.deepEqual(claim.inputs, {
    buyer_mandate: mandate,
    supplier_mandate: quote.supplier_mandate,
    supplier_opening_quote: quote.supplier_opening_quote,
    buyer_name: 'Buyer',
    supplier_name: 'Supplier',
    max_rounds: 6,
    supplier_signatory: quote.supplier_signatory,
    agreement_start_date: '2027-01-01',
  });
  assert.deepEqual((await (await call(pending, { token: bridgeToken })).json()).negotiations, []);

  const docx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01]);
  const doc = docx.toString('base64');
  const completion = {
    requisition_id: claim.requisition_id, claim_token: claim.claim_token,
    outcome: 'ESCALATION_REQUIRED', escalation_reason: 'Minimum order quantity', rounds_used: 2,
    documents: { buyer_brief: doc, supplier_brief: doc, draft_agreement: doc },
  };
  const complete = (body) => call('/internal/negotiation-completed', { method: 'POST', token: bridgeToken, body });
  assert.equal((await complete({ ...completion, claim_token: randomUUID() })).status, 409);
  assert.equal((await complete(completion)).status, 200);
  assert.equal((await complete(completion)).status, 200);
  assert.equal((await complete({ ...completion, escalation_reason: 'Changed' })).status, 409);
  assert.equal(files.size, 3);
  const visibleToBuyer = await (await call(path, { token: buyerToken })).json();
  const visibleToSupplier = (await client.callTool({
    name: 'get_negotiation_result', arguments: { requisition_id: completion.requisition_id },
  })).structuredContent;
  assert.equal(visibleToBuyer.outcome, 'ESCALATION_REQUIRED');
  assert.ok(visibleToBuyer.buyer_brief_url);
  assert.equal(visibleToBuyer.supplier_brief_url, null);
  assert.equal(visibleToSupplier.buyer_brief_url, null);
  assert.ok(visibleToSupplier.supplier_brief_url);
  assert.equal(visibleToBuyer.draft_agreement_url, visibleToSupplier.draft_agreement_url);
  assert.equal(Object.keys(visibleToBuyer).some((field) => field.includes('mandate')), false);
  const brief = new URL(visibleToBuyer.buyer_brief_url).pathname;
  assert.equal((await call(brief, { token: supplierToken })).status, 404);
  const download = await call(brief, { token: buyerToken });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), docx);

  const update = { decision: 'renegotiate', updated_mandate: 'New supplier terms' };
  const key = randomUUID();
  const decide = (body, token, decisionKey) => call(`${path}/decision`, {
    method: 'POST', token, body, key: decisionKey,
  });
  assert.equal((await decide({ decision: 'renegotiate' }, supplierToken, key)).status, 400);
  const child = (await client.callTool({
    name: 'submit_decision', arguments: { requisition_id: completion.requisition_id, idempotency_key: key, ...update },
  })).structuredContent;
  assert.equal(child?.status, 'RENEGOTIATING');
  assert.deepEqual(await (await decide(update, supplierToken, key)).json(), child);
  assert.equal((await decide({ decision: 'approve' }, supplierToken, key)).status, 409);
  assert.equal((await decide({ decision: 'approve' }, buyerToken, randomUUID())).status, 409);
  const childClaim = (await (await call(pending, { token: bridgeToken })).json()).negotiations[0];
  assert.equal(childClaim.requisition_id, child.new_requisition_id);
  assert.equal(childClaim.inputs.buyer_mandate, mandate);
  assert.equal(childClaim.inputs.supplier_mandate, update.updated_mandate);
  assert.equal(childClaim.inputs.supplier_opening_quote, quote.supplier_opening_quote);
  assert.equal((await complete({
    ...completion, requisition_id: childClaim.requisition_id, claim_token: childClaim.claim_token,
    outcome: 'PRELIMINARY_AGREEMENT', final_terms: 'Agreed terms', escalation_reason: null,
  })).status, 200);
  const approval = await call(`/v1/requisitions/${childClaim.requisition_id}/decision`, {
    method: 'POST', token: buyerToken, body: { decision: 'approve' }, key: randomUUID(),
  });
  assert.equal((await approval.json()).status, 'AGREED');
  const { rows } = await supabase.query(
    'SELECT event FROM public.webhook_outbox WHERE requisition_id IN ($1, $2) ORDER BY id',
    [claim.requisition_id, childClaim.requisition_id],
  );
  assert.deepEqual(rows.map(({ event }) => event), [
    'negotiation.quote_received', 'negotiation.completed',
    'negotiation.renegotiation_started', 'negotiation.completed',
  ]);
  assert.ok(scheduledWebhooks > 0);

  const attempts = await drainWebhookOutbox({
    database, webhookSecret, limit: 1, deliver: async () => { throw new Error('Fixture delivery failed'); },
  });
  assert.equal(attempts, 1);
  const { rows: [retry] } = await supabase.query(`
    select id::text, attempts, lease_token, next_attempt_at > now() as waiting
    from public.webhook_outbox where requisition_id = $1 and event = 'negotiation.quote_received'
  `, [claim.requisition_id]);
  assert.equal(retry.attempts, 1);
  assert.equal(retry.lease_token, null);
  assert.equal(retry.waiting, true);
  await supabase.query('update public.webhook_outbox set next_attempt_at = now() where id = $1', [retry.id]);
  assert.deepEqual(await (await call('/internal/webhook-outbox', { token: cronSecret })).json(), { attempted: 4 });
  assert.deepEqual(delivered.filter((event) => event.requisition_id === claim.requisition_id)
    .map((event) => event.event), ['negotiation.quote_received', 'negotiation.completed']);

  await t.test('private Quick MCP claims, acknowledgments, and REST interoperability', async (quick) => {
    const internalMcp = '/internal/mcp';
    const resourcePath = '/.well-known/oauth-protected-resource/internal/mcp';
    const authorizationPath = '/.well-known/oauth-authorization-server';
    const expectedOrigin = 'https://negotiation.example.test';
    for (const token of [undefined, 'invalid-bridge-token', buyerToken]) {
      const unauthorized = await call(internalMcp, { method: 'POST', token });
      assert.equal(unauthorized.status, 401);
      assert.ok(unauthorized.headers.get('www-authenticate')?.includes(`${expectedOrigin}${resourcePath}`));
    }
    const resourceMetadata = await (await call(resourcePath)).json();
    assert.equal(resourceMetadata.resource, `${expectedOrigin}${internalMcp}`);
    assert.deepEqual(resourceMetadata.authorization_servers, [expectedOrigin]);
    assert.deepEqual(resourceMetadata.scopes_supported, ['bridge']);
    const authMetadata = await (await call(authorizationPath)).json();
    assert.equal(authMetadata.token_endpoint, `${expectedOrigin}/internal/oauth2/token`);
    assert.deepEqual(authMetadata.grant_types_supported, ['client_credentials']);

    const tokenPath = new URL(authMetadata.token_endpoint).pathname;
    const issued = await fetch(new URL(tokenPath, base), {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`negotiation-bridge:${bridgeToken}`).toString('base64')}` },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'bridge' }),
    });
    assert.equal(issued.status, 200);
    const { access_token: quickToken, token_type: tokenType } = await issued.json();
    assert.ok(quickToken);
    assert.equal(tokenType.toLowerCase(), 'bearer');
    assert.equal((await call('/mcp', { method: 'POST', token: bridgeToken })).status, 401);
    assert.equal((await call('/mcp', { method: 'POST', token: quickToken })).status, 401);

    const bridge = new Client({ name: 'integration-quick', version: '1.0.0' });
    quick.after(() => bridge.close());
    await bridge.connect(new StreamableHTTPClientTransport(new URL(internalMcp, base), {
      requestInit: { headers: { Authorization: `Bearer ${quickToken}` } },
    }));
    const { tools } = await bridge.listTools();
    assert.deepEqual(tools.map(({ name }) => name), ['get_pending_negotiations', 'submit_negotiation_result']);
    const getPending = (args) => bridge.callTool({ name: 'get_pending_negotiations', arguments: args });
    const submitResult = (args) => bridge.callTool({ name: 'submit_negotiation_result', arguments: args });

    const { supplier_mandate, supplier_opening_quote, supplier_signatory } = quote;
    const quickIds = [];
    for (const part_number of ['quick-1', 'quick-2']) {
      const created = await call('/v1/requisitions', {
        method: 'POST', token: buyerToken, body: { ...input, part_number },
      });
      assert.equal(created.status, 201);
      const { requisition_id } = await created.json();
      const quotePath = `/v1/requisitions/${requisition_id}/quote`;
      const quoted = await call(quotePath, {
        method: 'POST', token: supplierToken, body: { supplier_mandate, supplier_opening_quote, supplier_signatory },
      });
      assert.equal(quoted.status, 200);
      quickIds.push(requisition_id);
    }

    for (const limit of [0, 51, 1.5]) {
      assert.equal((await getPending({ limit })).isError, true);
    }
    const claimed = await Promise.all([getPending({ limit: 1 }), getPending({ limit: 1 })]);
    const claimedRows = claimed.flatMap((result) => {
      assert.equal(result.structuredContent?.count, 1, JSON.stringify(result));
      return result.structuredContent.pending;
    });
    assert.deepEqual(new Set(claimedRows.map(({ requisition_id }) => requisition_id)), new Set(quickIds));
    const [first, second] = quickIds.map((id) => claimedRows.find(({ requisition_id }) => requisition_id === id));
    assert.match(first.claim_token, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    assert.notEqual(second.claim_token, first.claim_token);
    assert.deepEqual(first, {
      requisition_id: quickIds[0], claim_token: first.claim_token,
      buyer_mandate: mandate, supplier_mandate, supplier_opening_quote,
      buyer_name: 'Buyer', supplier_name: 'Supplier', max_rounds: 6,
      part_number: 'quick-1', supplier_signatory,
      agreement_start_date: '2027-01-01',
    });
    assert.deepEqual((await getPending({})).structuredContent, { pending: [], count: 0 });
    assert.deepEqual((await getPending({ limit: 50 })).structuredContent, { pending: [], count: 0 });

    const failure = {
      requisition_id: first.requisition_id, claim_token: first.claim_token,
      run_status: 'failed', error: 'Quick flow execution failed',
    };
    const failedAcknowledgment = { acknowledged: true, requisition_status: 'NEGOTIATING' };
    assert.equal((await submitResult({ ...failure, claim_token: second.claim_token })).isError, true);
    assert.deepEqual((await submitResult(failure)).structuredContent, failedAcknowledgment);
    assert.deepEqual((await submitResult(failure)).structuredContent, failedAcknowledgment);
    assert.equal((await submitResult({ ...failure, error: 'Different failure' })).isError, true);
    const { rows: failures } = await supabase.query(`
      SELECT claim_token, error FROM public.negotiation_failures WHERE requisition_id = $1
    `, [first.requisition_id]);
    assert.deepEqual(failures, [{ claim_token: first.claim_token, error: failure.error }]);
    const { rows: failureEvents } = await supabase.query(`
      SELECT event FROM public.webhook_outbox WHERE requisition_id = $1
    `, [first.requisition_id]);
    assert.deepEqual(failureEvents, []);
    assert.deepEqual((await (await call(pending, { token: bridgeToken })).json()).negotiations, []);
    const firstPath = `/v1/requisitions/${first.requisition_id}`;
    const publicFailure = await (await call(firstPath, { token: buyerToken })).json();
    assert.equal(publicFailure.status, 'NEGOTIATING');
    assert.equal(publicFailure.outcome, null);
    assert.equal(JSON.stringify(publicFailure).includes(failure.error), false);

    const quickCompletion = {
      ...completion, requisition_id: first.requisition_id, claim_token: first.claim_token,
      outcome: 'PRELIMINARY_AGREEMENT', final_terms: 'Reconciled Quick output',
      escalation_reason: null,
    };
    const { documents: quickDocuments, ...quickOutput } = quickCompletion;
    assert.equal((await submitResult({
      ...quickOutput, run_status: 'success', buyer_brief_path: 'workspace/buyer.docx',
    })).isError, true);
    assert.deepEqual((await submitResult({
      ...quickOutput, run_status: 'success', documents: quickDocuments,
    })).structuredContent, { acknowledged: true, requisition_status: 'AWAITING_HUMAN_REVIEW' });
    assert.deepEqual((await submitResult(failure)).structuredContent, {
      acknowledged: true, requisition_status: 'AWAITING_HUMAN_REVIEW',
    });
    assert.equal((await complete(quickCompletion)).status, 200);
    const reconciled = await (await call(firstPath, { token: buyerToken })).json();
    assert.equal(reconciled.final_terms, quickCompletion.final_terms);
    const quickBrief = await call(new URL(reconciled.buyer_brief_url).pathname, { token: buyerToken });
    assert.deepEqual(Buffer.from(await quickBrief.arrayBuffer()), docx);

    const alternateDocx = Buffer.concat([docx, Buffer.from([0x02])]);
    const candidates = [docx, alternateDocx].map((bytes, index) => ({
      ...completion, requisition_id: second.requisition_id, claim_token: second.claim_token,
      escalation_reason: `Concurrent result ${index + 1}`,
      documents: { ...completion.documents, buyer_brief: bytes.toString('base64') },
    }));
    const bothUploads = Promise.withResolvers();
    let uploadCount = 0;
    onUpload = () => {
      if (++uploadCount === 6) bothUploads.resolve();
      return bothUploads.promise;
    };
    let completed;
    try {
      completed = await Promise.all(candidates.map(complete));
    } finally {
      onUpload = undefined;
    }
    assert.deepEqual(completed.map(({ status }) => status).sort(), [200, 409]);
    const winner = completed.findIndex(({ status }) => status === 200);
    const result = await (await call(`/v1/requisitions/${second.requisition_id}`, { token: buyerToken })).json();
    assert.equal(result.escalation_reason, candidates[winner].escalation_reason);
    const winnerBrief = await call(new URL(result.buyer_brief_url).pathname, { token: buyerToken });
    assert.deepEqual(Buffer.from(await winnerBrief.arrayBuffer()), [docx, alternateDocx][winner]);
  });
});
