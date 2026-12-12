import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { AppError } from "./contracts.js";
import { readDocumentText } from "./docx.js";

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const definition = z
  .object({
    id,
    name: z.string().min(1).max(80),
    description: z.string().max(500),
    roles: z.array(z.enum(["buyer", "supplier"])).min(1),
    instructions: z.string().max(4000).default(""),
    platform_tools: z
      .array(
        z.enum([
          "list_requisitions",
          "get_negotiation_result",
          "read_document",
        ]),
      )
      .default([]),
    mcp: z
      .object({
        endpoint: z.url(),
        read_tools: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,59}$/)).max(30),
        credentials: z.record(
          z.string(),
          z
            .object({ bearer_env: z.string().regex(/^[A-Z][A-Z0-9_]+$/) })
            .strict(),
        ),
        organization_argument: z
          .string()
          .regex(/^[A-Za-z][A-Za-z0-9_]{0,79}$/)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const defaultAgents = [
  {
    id: "negotiation-advisor",
    name: "Negotiation Advisor",
    description:
      "Understand sourcing positions, negotiation outcomes and next steps.",
    roles: ["buyer", "supplier"],
    instructions: "Focus on negotiation economics, tradeoffs and human review.",
    platform_tools: [
      "list_requisitions",
      "get_negotiation_result",
      "read_document",
    ],
  },
  {
    id: "document-reviewer",
    name: "Document Reviewer",
    description:
      "Read your private brief and the shared draft agreement, with attention to assumptions and obligations.",
    roles: ["buyer", "supplier"],
    instructions:
      "Use the authorized document tool before explaining document contents. Identify unclear terms and payment obligations without claiming legal approval.",
    platform_tools: ["get_negotiation_result", "read_document"],
  },
];
const platformDefinitions = {
  list_requisitions: {
    description: "Read requisitions authorized for the current organization.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  get_negotiation_result: {
    description:
      "Read an authorized requisition through the negotiation MCP service.",
    parameters: {
      type: "object",
      properties: { requisition_id: { type: "string" } },
      required: ["requisition_id"],
      additionalProperties: false,
    },
  },
  read_document: {
    description: "Read the caller’s own brief or shared draft agreement.",
    parameters: {
      type: "object",
      properties: {
        requisition_id: { type: "string" },
        kind: {
          type: "string",
          enum: ["buyer-brief", "supplier-brief", "draft-agreement"],
        },
      },
      required: ["requisition_id", "kind"],
      additionalProperties: false,
    },
  },
};
export function loadAgents(raw) {
  const agents = z
    .array(definition)
    .min(1)
    .max(30)
    .parse(raw ? JSON.parse(raw) : defaultAgents);
  if (new Set(agents.map((x) => x.id)).size !== agents.length)
    throw new Error("Agent IDs must be unique.");
  for (const a of agents) {
    if (!a.mcp) continue;
    const u = new URL(a.mcp.endpoint);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash
    )
      throw new Error(
        "MCP agents require an HTTPS endpoint without embedded credentials or query parameters.",
      );
  }
  return agents;
}
export function authorizedAgent(agents, agentId, member) {
  const a = agents.find(
    (x) => x.id === agentId && x.roles.includes(member.scope),
  );
  if (!a)
    throw new AppError(
      403,
      "agent_not_permitted",
      "This agent is not available to your workspace role.",
    );
  return a;
}
export function loadConfiguredAgents(env) {
  if (env.AGENT_REGISTRY_FILE && env.AGENT_REGISTRY_JSON)
    throw new Error(
      "Configure one agent registry source, either a file or JSON.",
    );
  return loadAgents(
    env.AGENT_REGISTRY_FILE
      ? readFileSync(env.AGENT_REGISTRY_FILE, "utf8")
      : env.AGENT_REGISTRY_JSON,
  );
}
export function createAgentGateway({
  definitions = defaultAgents,
  negotiator,
  env = process.env,
  clientFactory,
} = {}) {
  const agents = loadAgents(JSON.stringify(definitions));
  function credential(agent, member) {
    const ref = agent.mcp?.credentials[member.key]?.bearer_env;
    const token = ref ? env[ref] : null;
    if (!token)
      throw new AppError(
        503,
        "agent_not_connected",
        "This agent is not connected for your workspace.",
      );
    return token;
  }
  async function withClient(a, m, fn) {
    const token = credential(a, m);
    const client = clientFactory
      ? clientFactory(a, m)
      : new Client({ name: "procurement-agent-gateway", version: "0.1.0" });
    try {
      if (!clientFactory)
        await client.connect(
          new StreamableHTTPClientTransport(new URL(a.mcp.endpoint), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          }),
          { timeout: 15000 },
        );
      return await fn(client);
    } finally {
      await client.close().catch(() => {});
    }
  }
  async function discover(client, a) {
    let cursor;
    const allowed = [];
    for (let page = 0; page < 10; page++) {
      const result = await client.listTools(cursor ? { cursor } : {}, {
        timeout: 15000,
      });
      for (const tool of result.tools) {
        if (
          a.mcp.read_tools.includes(tool.name) &&
          tool.annotations?.readOnlyHint === true &&
          tool.annotations?.destructiveHint !== true
        )
          allowed.push(tool);
      }
      cursor = result.nextCursor;
      if (!cursor) return allowed;
    }
    throw new AppError(
      502,
      "agent_tool_limit",
      "The agent returned too many tool pages.",
    );
  }
  const publicAgent = (a, m) => ({
    id: a.id,
    name: a.name,
    description: a.description,
    transport: a.mcp ? "MCP" : "MCP + API",
    connected: a.mcp
      ? !!(a.mcp.credentials[m.key] && env[a.mcp.credentials[m.key].bearer_env])
      : (negotiator.configured?.(m) ?? true),
    read_only: true,
  });
  return {
    catalog: (member) =>
      agents
        .filter((a) => a.roles.includes(member.scope))
        .map((a) => publicAgent(a, member)),
    select: (agentId, member) => authorizedAgent(agents, agentId, member),
    async tools(a, m) {
      a = authorizedAgent(agents, a.id, m);
      const tools = a.platform_tools.map((name) => ({
        type: "function",
        function: { name, ...platformDefinitions[name] },
      }));
      if (a.mcp) {
        const discovered = await withClient(a, m, (c) => discover(c, a));
        for (const tool of discovered) {
          tools.push({
            type: "function",
            function: {
              name: `mcp__${tool.name}`,
              description: String(tool.description ?? tool.name).slice(0, 600),
              parameters: tool.inputSchema,
            },
          });
        }
      }
      return tools;
    },
    async call(a, m, name, args) {
      a = authorizedAgent(agents, a.id, m);
      if (!args || typeof args !== "object" || Array.isArray(args))
        throw new AppError(
          400,
          "invalid_tool_input",
          "The tool requires an argument object.",
        );
      if (name.startsWith("mcp__")) {
        const tool = name.slice(5);
        if (!a.mcp?.read_tools.includes(tool))
          throw new AppError(
            403,
            "tool_not_allowed",
            "This tool is not enabled for the selected agent.",
          );
        const input = {
          ...args,
          ...(a.mcp.organization_argument
            ? { [a.mcp.organization_argument]: m.org_id }
            : {}),
        };
        return withClient(a, m, async (c) => {
          const enabled = await discover(c, a);
          if (!enabled.some((x) => x.name === tool))
            throw new AppError(
              403,
              "tool_not_read_only",
              "The tool is not available as a read operation.",
            );
          const result = await c.callTool(
            { name: tool, arguments: input },
            undefined,
            { timeout: 15000 },
          );
          if (result.isError)
            throw new AppError(
              502,
              "agent_tool_error",
              "The agent tool could not complete the request.",
            );
          return result.structuredContent ?? result.content;
        });
      }
      if (!a.platform_tools.includes(name))
        throw new AppError(
          403,
          "tool_not_allowed",
          "This tool is not enabled for the selected agent.",
        );
      if (name === "list_requisitions") return negotiator.list(m);
      if (name === "get_negotiation_result")
        return negotiator.result(m, args.requisition_id);
      if (name === "read_document")
        return {
          source: args.kind,
          ...(await readDocumentText(
            await negotiator.document(m, args.requisition_id, args.kind),
          )),
        };
      throw new AppError(
        403,
        "tool_not_allowed",
        "This tool is not available.",
      );
    },
  };
}
