import type { Adapter, Member } from "./types";
export function createLiveAdapter(): Adapter {
  async function request(
    path: string,
    member?: Member,
    options: RequestInit = {},
  ) {
    const r = await fetch(`/api${path}`, {
      credentials: "same-origin",
      ...options,
      headers: {
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(member ? { "X-Workspace": member.key } : {}),
        ...options.headers,
      },
      signal: AbortSignal.timeout(60000),
    });
    if (!r.ok) {
      const body = await r.json().catch(() => null);
      throw new Error(body?.message ?? "The request could not be completed.");
    }
    return r;
  }
  return {
    sample: false,
    agents: async (m) => (await (await request("/agents", m)).json()).agents,
    session: async () => {
      const r = await request("/session");
      return r.json();
    },
    list: async (m) =>
      (await (await request("/requisitions", m)).json()).requisitions,
    get: async (m, id) =>
      (await request(`/requisitions/${encodeURIComponent(id)}`, m)).json(),
    create: async (m, data) =>
      (
        await request("/requisitions", m, {
          method: "POST",
          body: JSON.stringify(data),
        })
      ).json(),
    quote: async (m, id, data) =>
      (
        await request(`/requisitions/${encodeURIComponent(id)}/quote`, m, {
          method: "POST",
          body: JSON.stringify(data),
        })
      ).json(),
    decide: async (m, id, data, key) =>
      (
        await request(`/requisitions/${encodeURIComponent(id)}/decision`, m, {
          method: "POST",
          body: JSON.stringify(data),
          headers: { "Idempotency-Key": key },
        })
      ).json(),
    chat: async (m, message, id, agentId) =>
      (
        await request("/advisor", m, {
          method: "POST",
          body: JSON.stringify({
            message,
            ...(id ? { requisition_id: id } : {}),
            ...(agentId ? { agent_id: agentId } : {}),
          }),
        })
      ).json(),
    document: async (m, id, kind) => {
      const r = await request(
        `/requisitions/${encodeURIComponent(id)}/documents/${kind}`,
        m,
      );
      return { blob: await r.blob(), filename: `${kind}.docx` };
    },
    credits: () => null,
    logout: async () => {
      await request("/auth/logout", undefined, { method: "POST" });
    },
  };
}
