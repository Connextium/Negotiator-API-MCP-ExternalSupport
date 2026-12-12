import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createWorkspaceApp } from "../server/app.js";

const member = {
  key: "buyer-acme",
  org_id: "acme",
  scope: "buyer",
  name: "Acme",
};
const env = {
  APP_ORIGIN: "https://workspace.example.com",
  WORKSPACE_MEMBERSHIPS_JSON: JSON.stringify({ "user-one": [member] }),
};
async function start(t, options = {}) {
  const calls = [];
  const app = createWorkspaceApp({
    env,
    serveStatic: false,
    authFactory: (req) => ({
      auth: {
        getUser: async () => ({
          data: {
            user:
              req.get("Cookie") === "session=valid"
                ? { id: "user-one", email: "buyer@example.com" }
                : null,
          },
        }),
      },
    }),
    negotiator: {
      list: async (m) => {
        calls.push(m);
        return { requisitions: [] };
      },
      create: async (m, input) => {
        calls.push({ m, input });
        return { requisition_id: "req_new" };
      },
    },
    ...options,
  });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    calls,
    request: (path, options = {}) => fetch(origin + path, options),
  };
}

test("no Auth configuration exposes only a signed-out session and blocks protected routes", async (t) => {
  const { request } = await start(t, { authFactory: undefined });
  const session = await (await request("/api/session")).json();
  assert.equal(session.google_enabled, false);
  assert.equal(session.user, null);
  assert.equal((await request("/api/requisitions")).status, 503);
});

test("Google login starts a PKCE flow with secure HTTP-only cookies and a fixed callback", async (t) => {
  const { request } = await start(t, {
    authFactory: undefined,
    env: {
      ...env,
      SUPABASE_URL: "https://identity.example.com",
      SUPABASE_PUBLISHABLE_KEY: "public-test-key",
    },
    fetcher: async () => {
      throw Error("OAuth initiation must not contact a remote server");
    },
  });
  const response = await request("/api/auth/google", { redirect: "manual" });
  assert.equal(response.status, 303);
  const target = new URL(response.headers.get("location"));
  assert.equal(target.origin, "https://identity.example.com");
  assert.equal(target.searchParams.get("provider"), "google");
  assert.equal(
    target.searchParams.get("redirect_to"),
    `${env.APP_ORIGIN}/api/auth/callback`,
  );
  assert.equal(target.searchParams.get("code_challenge_method"), "s256");
  const cookies = response.headers.get("set-cookie");
  assert.match(cookies, /HttpOnly/);
  assert.match(cookies, /Secure/);
  assert.match(cookies, /SameSite=Lax/);
});

test("verified user and explicit workspace membership are both required", async (t) => {
  const { request, calls } = await start(t);
  assert.equal(
    (
      await request("/api/requisitions", {
        headers: { "X-Workspace": member.key },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await request("/api/requisitions", {
        headers: { Cookie: "session=valid", "X-Workspace": "other-org" },
      })
    ).status,
    403,
  );
  const result = await request("/api/requisitions", {
    headers: { Cookie: "session=valid", "X-Workspace": member.key },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(calls, [member]);
  assert.match(result.headers.get("cache-control"), /no-store/);
  assert.match(
    result.headers.get("content-security-policy"),
    /frame-ancestors 'none'/,
  );
});

test("cross-origin writes and forged buyer identity are rejected", async (t) => {
  const { request, calls } = await start(t);
  const headers = {
    Cookie: "session=valid",
    "X-Workspace": member.key,
    "Content-Type": "application/json",
  };
  const input = {
    supplier_org_id: "pacific",
    buyer_mandate: "private",
    max_rounds: 6,
  };
  assert.equal(
    (
      await request("/api/requisitions", {
        method: "POST",
        headers: { ...headers, Origin: "https://attacker.example.com" },
        body: JSON.stringify(input),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request("/api/requisitions", {
        method: "POST",
        headers: { ...headers, Origin: env.APP_ORIGIN },
        body: JSON.stringify({ ...input, buyer_org_id: "forged" }),
      })
    ).status,
    400,
  );
  const valid = await request("/api/requisitions", {
    method: "POST",
    headers: { ...headers, Origin: env.APP_ORIGIN },
    body: JSON.stringify(input),
  });
  assert.equal(valid.status, 201);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].m, member);
});

test("decisions require a stable UUID and renegotiation requires an updated mandate", async (t) => {
  const { request } = await start(t);
  const headers = {
    Cookie: "session=valid",
    "X-Workspace": member.key,
    Origin: env.APP_ORIGIN,
    "Content-Type": "application/json",
  };
  const noKey = await request("/api/requisitions/req_one/decision", {
    method: "POST",
    headers,
    body: JSON.stringify({ decision: "approve" }),
  });
  assert.equal(noKey.status, 400);
  const noMandate = await request("/api/requisitions/req_one/decision", {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ decision: "renegotiate" }),
  });
  assert.equal(noMandate.status, 400);
});

test("malformed JSON returns a validation response and billing stays unavailable", async (t) => {
  const { request } = await start(t);
  const headers = {
    Cookie: "session=valid",
    "X-Workspace": member.key,
    Origin: env.APP_ORIGIN,
    "Content-Type": "application/json",
  };
  assert.equal(
    (await request("/api/advisor", { method: "POST", headers, body: "{" }))
      .status,
    400,
  );
  const billing = await (await request("/api/credits", { headers })).json();
  assert.equal(billing.enabled, false);
  assert.equal(billing.balance, null);
});
