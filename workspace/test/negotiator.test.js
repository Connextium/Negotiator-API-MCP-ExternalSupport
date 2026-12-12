import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { createNegotiator } from "../server/negotiator.js";
import { createMcpHandler } from "../../src/mcp.js";

const buyer = {
  key: "buyer-acme",
  org_id: "acme",
  scope: "buyer",
  name: "Acme",
};
const supplier = {
  key: "supplier-pacific",
  org_id: "pacific",
  scope: "supplier",
  name: "Pacific",
};
const record = {
  requisition_id: "req_one",
  buyer_org_id: "acme",
  supplier_org_id: "pacific",
  status: "AWAITING_HUMAN_REVIEW",
};
const integrations = {
  "buyer-acme": { client_id: "buyer-id", client_secret: "buyer-secret" },
  "supplier-pacific": {
    client_id: "supplier-id",
    client_secret: "supplier-secret",
  },
};

function fixture(overrides = {}) {
  const calls = [];
  const client = createNegotiator({
    origin: "https://negotiation.example.com",
    integrations,
    fetcher: async (url, options) => {
      calls.push({ url, ...options });
      if (url.endsWith("/oauth2/token"))
        return Response.json({
          access_token: "test-token",
          scope: new URLSearchParams(options.body).get("scope"),
          expires_in: 3600,
        });
      return overrides.fetcher
        ? overrides.fetcher(url, options)
        : Response.json(record);
    },
  });
  return { client, calls };
}

test("buyer identity is server-derived and tokens are cached server-side", async () => {
  const { client, calls } = fixture();
  await client.create(buyer, {
    buyer_org_id: "forged",
    supplier_org_id: "pacific",
    buyer_mandate: "private",
    max_rounds: 6,
  });
  await client.get(buyer, "req_one");
  assert.equal(JSON.parse(calls[1].body).buyer_org_id, "acme");
  assert.equal(calls.filter((c) => c.url.endsWith("/oauth2/token")).length, 1);
  assert.equal(calls[1].headers.Authorization, "Bearer test-token");
  assert.equal(calls[1].redirect, "error");
});

test("result ownership and quote role are enforced before mutation", async () => {
  const { client, calls } = fixture({
    fetcher: () => Response.json({ ...record, buyer_org_id: "other" }),
  });
  await assert.rejects(
    client.get(buyer, "req_one"),
    (e) => e.code === "organization_mismatch",
  );
  await assert.rejects(
    client.quote(buyer, "req_one", {}),
    (e) => e.code === "supplier_required",
  );
  assert.equal(
    calls.filter((c) => c.method === "POST" && c.url.includes("/quote")).length,
    0,
  );
});

test("decision retry forwards the same idempotency key without rewriting it", async () => {
  const { client, calls } = fixture();
  const key = "4b1f0f4b-86a6-4926-a82e-401109f4bc91";
  await client.decide(buyer, "req_one", { decision: "approve" }, key);
  await client.decide(buyer, "req_one", { decision: "approve" }, key);
  const writes = calls.filter((c) => c.url.endsWith("/decision"));
  assert.equal(writes.length, 2);
  assert.equal(
    writes.every((c) => c.headers["Idempotency-Key"] === key),
    true,
  );
});

test("private documents cannot be read by the opposite principal", async () => {
  const { client, calls } = fixture();
  await assert.rejects(
    client.document(buyer, "req_one", "supplier-brief"),
    (e) => e.status === 404,
  );
  await assert.rejects(
    client.document(supplier, "req_one", "buyer-brief"),
    (e) => e.status === 404,
  );
  assert.equal(calls.length, 0);
  await assert.rejects(
    client.get(buyer, "../internal"),
    (e) => e.code === "invalid_id",
  );
});

test("core MCP adapter interoperates with the repository’s real stateless MCP handler", async (t) => {
  const app = express();
  app.use(express.json());
  app.post("/oauth2/token", (req, res) =>
    res.json({ access_token: "test-token", scope: "buyer", expires_in: 3600 }),
  );
  const operations = {
    getRequisition: async ({ party, requisitionId }) => {
      assert.equal(party.org_id, "acme");
      assert.equal(requisitionId, "req_one");
      return record;
    },
  };
  const handler = createMcpHandler({
    publicBaseUrl: "https://example.com",
    operations,
  });
  app.post("/mcp", (req, res, next) => {
    req.party = { org_id: "acme", scope: "buyer" };
    handler(req, res).catch(next);
  });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const client = createNegotiator({
    origin: `http://127.0.0.1:${server.address().port}`,
    integrations,
  });
  const result = await client.result(buyer, "req_one");
  assert.equal(result.requisition_id, record.requisition_id);
  const catalog = await client.tools(buyer);
  assert.equal(
    catalog.tools.some((t) => t.name === "get_negotiation_result"),
    true,
  );
});
