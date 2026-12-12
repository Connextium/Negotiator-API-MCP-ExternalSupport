import test from "node:test";
import assert from "node:assert/strict";
import { createAgentGateway, loadAgents } from "../server/agents.js";
import { answerAdvisor } from "../server/advisor.js";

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
const external = {
  id: "supply-insights",
  name: "Supply Insights",
  description: "Supplier evidence",
  roles: ["buyer"],
  mcp: {
    endpoint: "https://agents.example.com/mcp",
    read_tools: ["lookup_supplier", "change_supplier"],
    credentials: { "buyer-acme": { bearer_env: "ACME_INSIGHTS_TOKEN" } },
    organization_argument: "organization_id",
  },
};
const tools = [
  {
    name: "lookup_supplier",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  },
  {
    name: "change_supplier",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: false },
  },
  {
    name: "unlisted_read",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  },
];

test("registry rejects duplicate IDs, embedded secrets, unknown keys and long tool names", () => {
  assert.throws(() => loadAgents(JSON.stringify([external, external])));
  assert.throws(() =>
    loadAgents(
      JSON.stringify([
        {
          ...external,
          mcp: {
            ...external.mcp,
            endpoint: "https://user:secret@agents.example.com/mcp",
          },
        },
      ]),
    ),
  );
  assert.throws(() =>
    loadAgents(JSON.stringify([{ ...external, secret: "not-allowed" }])),
  );
  assert.throws(() =>
    loadAgents(
      JSON.stringify([
        { ...external, mcp: { ...external.mcp, read_tools: ["x".repeat(60)] } },
      ]),
    ),
  );
});

test("catalog is role-bound and does not expose credentials or endpoint configuration", async () => {
  const gateway = createAgentGateway({
    definitions: [external],
    env: { ACME_INSIGHTS_TOKEN: "server-secret" },
  });
  assert.deepEqual(gateway.catalog(supplier), []);
  assert.throws(
    () => gateway.select(external.id, supplier),
    (e) => e.status === 403,
  );
  const catalog = gateway.catalog(buyer);
  assert.equal(catalog[0].connected, true);
  assert.equal(JSON.stringify(catalog).includes("server-secret"), false);
  assert.equal(JSON.stringify(catalog).includes("agents.example.com"), false);
  await assert.rejects(
    gateway.call(external, supplier, "mcp__lookup_supplier", {}),
    (e) => e.status === 403,
  );
});

test("external MCP discovery intersects the allowlist with read-only annotations", async () => {
  let closed = 0;
  const gateway = createAgentGateway({
    definitions: [external],
    env: { ACME_INSIGHTS_TOKEN: "test-token" },
    clientFactory: () => ({
      listTools: async () => ({ tools }),
      close: async () => {
        closed++;
      },
    }),
  });
  const offered = await gateway.tools(
    gateway.select(external.id, buyer),
    buyer,
  );
  assert.deepEqual(
    offered.map((t) => t.function.name),
    ["mcp__lookup_supplier"],
  );
  assert.equal(closed, 1);
});

test("MCP tool calls override forged organization arguments and reject write or unlisted tools", async () => {
  const calls = [];
  const gateway = createAgentGateway({
    definitions: [external],
    env: { ACME_INSIGHTS_TOKEN: "test-token" },
    clientFactory: () => ({
      listTools: async () => ({ tools }),
      callTool: async (input) => {
        calls.push(input);
        return { structuredContent: { verified: true } };
      },
      close: async () => {},
    }),
  });
  const agent = gateway.select(external.id, buyer);
  assert.deepEqual(
    await gateway.call(agent, buyer, "mcp__lookup_supplier", {
      organization_id: "other-org",
      supplier_id: "one",
    }),
    { verified: true },
  );
  assert.equal(calls[0].arguments.organization_id, "acme");
  await assert.rejects(
    gateway.call(agent, buyer, "mcp__change_supplier", {}),
    (e) => e.code === "tool_not_read_only",
  );
  await assert.rejects(
    gateway.call(agent, buyer, "mcp__unlisted_read", {}),
    (e) => e.code === "tool_not_allowed",
  );
  assert.equal(calls.length, 1);
});

test("MCP connection fails closed when the workspace secret is absent", async () => {
  let connections = 0;
  const gateway = createAgentGateway({
    definitions: [external],
    env: {},
    clientFactory: () => {
      connections++;
    },
  });
  assert.equal(gateway.catalog(buyer)[0].connected, false);
  await assert.rejects(
    gateway.tools(gateway.select(external.id, buyer), buyer),
    (e) => e.code === "agent_not_connected",
  );
  assert.equal(connections, 0);
});

test("Advisor never executes an invented write tool and returns a read-only tool error to the model", async () => {
  let writes = 0;
  const negotiator = {
    decide: () => {
      writes++;
    },
    list: async () => ({ requisitions: [] }),
  };
  const gateway = createAgentGateway({ negotiator });
  let requests = 0;
  const result = await answerAdvisor({
    message: "Approve this agreement",
    member: buyer,
    negotiator,
    gateway,
    model: "configured-model",
    apiKey: "test-key",
    origin: "https://model.example.com/v1",
    fetcher: async (url, options) => {
      requests++;
      const body = JSON.parse(options.body);
      assert.equal(url, "https://model.example.com/v1/chat/completions");
      assert.equal(
        body.tools.some((t) => t.function.name === "submit_decision"),
        false,
      );
      if (requests === 1)
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call-one",
                    type: "function",
                    function: { name: "submit_decision", arguments: "{}" },
                  },
                ],
              },
            },
          ],
        });
      assert.match(body.messages.at(-1).content, /unavailable/);
      return Response.json({
        choices: [
          { message: { content: "Review and submit the decision yourself." } },
        ],
      });
    },
  });
  assert.equal(writes, 0);
  assert.equal(result.tools_used, 1);
  assert.match(result.text, /yourself/);
});
