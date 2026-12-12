import { AppError, safeId } from "./contracts.js";
export function createNegotiator({ origin, integrations, fetcher = fetch }) {
  const tokens = new Map();
  async function token(member) {
    const c = integrations[member.key];
    if (!c)
      throw new AppError(
        503,
        "integration_pending",
        "The organization integration is not configured.",
      );
    const old = tokens.get(member.key);
    if (old && old.expires > Date.now()) return old.token;
    const basic = Buffer.from(
      `${encodeURIComponent(c.client_id)}:${encodeURIComponent(c.client_secret)}`,
    ).toString("base64");
    const r = await fetcher(`${origin}/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        scope: member.scope,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok)
      throw new AppError(
        502,
        "integration_auth_failed",
        "The negotiation service could not authenticate this organization.",
      );
    const data = await r.json();
    if (!data.access_token || data.scope !== member.scope)
      throw new AppError(
        502,
        "integration_scope_mismatch",
        "The configured integration does not match this workspace role.",
      );
    tokens.set(member.key, {
      token: data.access_token,
      expires:
        Date.now() + Math.max(0, (Number(data.expires_in) || 60) - 30) * 1000,
    });
    return data.access_token;
  }
  async function request(
    member,
    path,
    { method = "GET", body, key, raw = false } = {},
  ) {
    const access = await token(member);
    const r = await fetcher(`${origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${access}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(raw ? 30000 : 15000),
      redirect: "error",
    });
    if (!r.ok) {
      if (r.status === 401) tokens.delete(member.key);
      let detail;
      try {
        detail = await r.json();
      } catch {}
      throw new AppError(
        r.status >= 500 ? 502 : r.status,
        detail?.error ?? "negotiator_error",
        detail?.message ??
          "The negotiation service could not complete the request.",
      );
    }
    return raw ? r : r.json();
  }
  let sequence = 1;
  function assertParty(member, record) {
    const own =
      member.scope === "buyer" ? record.buyer_org_id : record.supplier_org_id;
    if (own !== member.org_id)
      throw new AppError(
        403,
        "organization_mismatch",
        "The configured integration does not match this organization.",
      );
    return record;
  }
  async function get(member, id) {
    return assertParty(
      member,
      await request(member, `/v1/requisitions/${safeId(id)}`),
    );
  }
  // The upstream server is stateless, JSON-enabled Streamable HTTP. Each request needs both Accept media types.
  async function mcp(member, method, params) {
    const access = await token(member);
    const call = async (method, params) => {
      const r = await fetcher(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${access}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-03-26",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: sequence++,
          method,
          params,
        }),
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      });
      if (!r.ok)
        throw new AppError(
          r.status >= 500 ? 502 : r.status,
          "mcp_error",
          "The negotiation tool is unavailable.",
        );
      const data = await r.json();
      if (data.error || data.result?.isError)
        throw new AppError(
          409,
          "mcp_tool_error",
          "The requested tool result is unavailable to this workspace.",
        );
      return data.result;
    };
    await call("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "procurement-workspace", version: "0.1.0" },
    });
    return call(method, params);
  }
  return {
    configured: (m) => !!integrations[m.key],
    list: async (m, status) => {
      const data = await request(
        m,
        `/v1/requisitions?${new URLSearchParams({ party_org_id: m.org_id, ...(status ? { status } : {}) })}`,
      );
      for (const record of data.requisitions ?? []) assertParty(m, record);
      return data;
    },
    get,
    create: (m, body) => {
      if (m.scope !== "buyer")
        throw new AppError(
          403,
          "buyer_required",
          "Only buyers can create requisitions.",
        );
      return request(m, "/v1/requisitions", {
        method: "POST",
        body: { ...body, buyer_org_id: m.org_id },
      });
    },
    quote: async (m, id, body) => {
      if (m.scope !== "supplier")
        throw new AppError(
          403,
          "supplier_required",
          "Only suppliers can submit a quote.",
        );
      await get(m, id);
      return request(m, `/v1/requisitions/${safeId(id)}/quote`, {
        method: "POST",
        body,
      });
    },
    decide: async (m, id, body, key) => {
      await get(m, id);
      return request(m, `/v1/requisitions/${safeId(id)}/decision`, {
        method: "POST",
        body,
        key,
      });
    },
    document: async (m, id, kind) => {
      if (
        !["buyer-brief", "supplier-brief", "draft-agreement"].includes(kind) ||
        (kind === "buyer-brief" && m.scope !== "buyer") ||
        (kind === "supplier-brief" && m.scope !== "supplier")
      )
        throw new AppError(404, "document_not_found", "Document not found.");
      await get(m, id);
      return request(m, `/v1/requisitions/${safeId(id)}/documents/${kind}`, {
        raw: true,
      });
    },
    tools: (m) => mcp(m, "tools/list", {}),
    result: async (m, id) => {
      const r = await mcp(m, "tools/call", {
        name: "get_negotiation_result",
        arguments: { requisition_id: safeId(id) },
      });
      const data =
        r.structuredContent ??
        JSON.parse(r.content?.find((x) => x.type === "text")?.text ?? "{}");
      return assertParty(m, data);
    },
  };
}
