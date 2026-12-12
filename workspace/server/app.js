import express from "express";
import { createServerClient } from "@supabase/ssr";
import { stringifySetCookie } from "cookie";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  membershipsSchema,
  integrationsSchema,
  authorizeMember,
  AppError,
  safeOrigin,
  createSchema,
  quoteSchema,
  decisionSchema,
  idempotencySchema,
} from "./contracts.js";
import { createNegotiator } from "./negotiator.js";
import { answerAdvisor } from "./advisor.js";
import { createAgentGateway, loadConfiguredAgents } from "./agents.js";

export function createWorkspaceApp({
  env = process.env,
  fetcher = fetch,
  authFactory,
  negotiator: injectedNegotiator,
  serveStatic = true,
} = {}) {
  const origin = safeOrigin(env.APP_ORIGIN ?? "http://localhost:3100", true);
  const apiOrigin = safeOrigin(
    env.NEGOTIATOR_API_ORIGIN ?? "https://negotiator-api-support.vercel.app",
    true,
  );
  const members = membershipsSchema.parse(
    JSON.parse(env.WORKSPACE_MEMBERSHIPS_JSON ?? "{}"),
  );
  const integrations = integrationsSchema.parse(
    JSON.parse(env.WORKSPACE_INTEGRATIONS_JSON ?? "{}"),
  );
  const negotiator =
    injectedNegotiator ??
    createNegotiator({ origin: apiOrigin, integrations, fetcher });
  const gateway = createAgentGateway({
    definitions: loadConfiguredAgents(env),
    negotiator,
    env,
  });
  const authConfigured = !!(env.SUPABASE_URL && env.SUPABASE_PUBLISHABLE_KEY);
  const advisorConfigured = !!(
    env.ADVISOR_API_KEY &&
    env.ADVISOR_MODEL &&
    env.ADVISOR_API_ORIGIN
  );
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      "X-Frame-Options": "DENY",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    });
    if (origin.startsWith("https:"))
      res.set("Strict-Transport-Security", "max-age=31536000");
    if (req.path.startsWith("/api/"))
      res.set("Cache-Control", "private, no-store");
    next();
  });
  app.use("/api", express.json({ limit: "64kb" }));
  app.use("/api", (req, res, next) => {
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      req.get("Origin") !== origin
    )
      return next(
        new AppError(
          403,
          "origin_required",
          "Use this application to submit changes.",
        ),
      );
    next();
  });
  function auth(req, res) {
    if (authFactory) return authFactory(req, res);
    if (!authConfigured)
      throw new AppError(
        503,
        "auth_pending",
        "Google sign-in has not been configured.",
      );
    return createServerClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
      global: { fetch: fetcher },
      cookieOptions: {
        path: "/",
        httpOnly: true,
        secure: origin.startsWith("https:"),
        sameSite: "lax",
      },
      cookies: {
        getAll() {
          return (req.get("Cookie") ?? "").split(";").flatMap((item) => {
            const pos = item.indexOf("=");
            if (pos < 0) return [];
            try {
              return [
                {
                  name: item.slice(0, pos).trim(),
                  value: decodeURIComponent(item.slice(pos + 1)),
                },
              ];
            } catch {
              return [];
            }
          });
        },
        setAll(values) {
          for (const { name, value, options } of values)
            res.append(
              "Set-Cookie",
              stringifySetCookie({
                ...options,
                name,
                value,
                httpOnly: true,
                secure: origin.startsWith("https:"),
                sameSite: "lax",
                path: "/",
              }),
            );
        },
      },
    });
  }
  const limits = new Map();
  function throttle(req, res, next) {
    const key = req.ip ?? "unknown";
    const now = Date.now();
    const old = limits.get(key);
    const item =
      old && old.until > now ? old : { count: 0, until: now + 60000 };
    item.count++;
    limits.set(key, item);
    if (limits.size > 10000)
      for (const [k, v] of limits) if (v.until < now) limits.delete(k);
    if (item.count > 60)
      return next(
        new AppError(
          429,
          "rate_limit",
          "Too many requests. Try again in a moment.",
        ),
      );
    next();
  }
  app.use("/api", throttle);
  app.get("/api/session", async (req, res) => {
    if (!authConfigured && !authFactory)
      return res.json({
        user: null,
        memberships: [],
        google_enabled: false,
        advisor_enabled: advisorConfigured,
        billing_enabled: false,
      });
    const { data, error } = await auth(req, res).auth.getUser();
    if (error || !data.user)
      return res.json({
        user: null,
        memberships: [],
        google_enabled: true,
        advisor_enabled: advisorConfigured,
        billing_enabled: false,
      });
    res.json({
      user: {
        id: data.user.id,
        email: data.user.email,
        name: data.user.user_metadata?.full_name ?? "Your workspace",
      },
      memberships: members[data.user.id] ?? [],
      google_enabled: true,
      advisor_enabled: advisorConfigured,
      billing_enabled: false,
    });
  });
  app.get("/api/auth/google", async (req, res) => {
    const { data, error } = await auth(req, res).auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: `${origin}/api/auth/callback`,
        skipBrowserRedirect: true,
        scopes: "openid email profile",
      },
    });
    if (error || !data.url)
      throw new AppError(
        503,
        "auth_unavailable",
        "Google sign-in is unavailable.",
      );
    res.redirect(303, data.url);
  });
  app.get("/api/auth/callback", async (req, res) => {
    if (typeof req.query.code !== "string")
      return res.redirect(303, "/?auth=failed");
    const { error } = await auth(req, res).auth.exchangeCodeForSession(
      req.query.code,
    );
    res.redirect(303, error ? "/?auth=failed" : "/");
  });
  app.post("/api/auth/logout", async (req, res) => {
    const { error } = await auth(req, res).auth.signOut();
    if (error)
      throw new AppError(
        503,
        "logout_failed",
        "Sign-out could not be completed. Please retry.",
      );
    res.sendStatus(204);
  });
  app.use("/api", async (req, res, next) => {
    const { data, error } = await auth(req, res).auth.getUser();
    if (error || !data.user)
      throw new AppError(
        401,
        "sign_in_required",
        "Sign in to use your organization’s workspace.",
      );
    req.workspaceMember = authorizeMember(
      members,
      data.user.id,
      req.get("X-Workspace"),
    );
    next();
  });
  app.get("/api/requisitions", async (req, res) =>
    res.json(
      await negotiator.list(
        req.workspaceMember,
        typeof req.query.status === "string" ? req.query.status : undefined,
      ),
    ),
  );
  app.get("/api/requisitions/:id", async (req, res) =>
    res.json(await negotiator.get(req.workspaceMember, req.params.id)),
  );
  app.post("/api/requisitions", async (req, res) =>
    res
      .status(201)
      .json(
        await negotiator.create(
          req.workspaceMember,
          createSchema.parse(req.body),
        ),
      ),
  );
  app.post("/api/requisitions/:id/quote", async (req, res) =>
    res.json(
      await negotiator.quote(
        req.workspaceMember,
        req.params.id,
        quoteSchema.parse(req.body),
      ),
    ),
  );
  app.post("/api/requisitions/:id/decision", async (req, res) =>
    res.json(
      await negotiator.decide(
        req.workspaceMember,
        req.params.id,
        decisionSchema.parse(req.body),
        idempotencySchema.parse(req.get("Idempotency-Key")),
      ),
    ),
  );
  app.get("/api/requisitions/:id/documents/:kind", async (req, res) => {
    const r = await negotiator.document(
      req.workspaceMember,
      req.params.id,
      req.params.kind,
    );
    res.attachment(`${req.params.kind}.docx`);
    res.type(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    await pipeline(Readable.fromWeb(r.body), res);
  });
  app.get("/api/mcp/tools", async (req, res) =>
    res.json(await negotiator.tools(req.workspaceMember)),
  );
  app.get("/api/agents", (req, res) =>
    res.json({ agents: gateway.catalog(req.workspaceMember) }),
  );
  app.get("/api/mcp/requisitions/:id", async (req, res) =>
    res.json(await negotiator.result(req.workspaceMember, req.params.id)),
  );
  app.post("/api/advisor", async (req, res) => {
    const input = z
      .object({
        message: z.string().trim().min(1).max(4000),
        requisition_id: z.string().max(160).optional(),
        agent_id: z.string().max(40).default("negotiation-advisor"),
      })
      .strict()
      .parse(req.body);
    const base = env.ADVISOR_API_ORIGIN
      ? new URL(env.ADVISOR_API_ORIGIN)
      : null;
    if (base) {
      safeOrigin(base.origin);
      if (base.search || base.hash || base.username || base.password)
        throw new Error("Invalid Advisor endpoint.");
    }
    res.json(
      await answerAdvisor({
        message: input.message,
        requisitionId: input.requisition_id,
        member: req.workspaceMember,
        negotiator,
        gateway,
        agentId: input.agent_id,
        model: env.ADVISOR_MODEL,
        apiKey: env.ADVISOR_API_KEY,
        origin: base ? base.origin + base.pathname.replace(/\/$/, "") : "",
        fetcher,
      }),
    );
  });
  // Billing is intentionally unavailable until atomic credit reservation and provider webhooks are implemented.
  app.get("/api/credits", (req, res) =>
    res.json({
      enabled: false,
      balance: null,
      reason: "billing_setup_reserved",
    }),
  );
  app.use("/api", (req, res, next) =>
    next(new AppError(404, "not_found", "Route not found.")),
  );
  if (serveStatic) {
    const dist = resolve(import.meta.dirname, "../dist");
    app.use(express.static(dist, { index: "index.html" }));
    app.get(/^(?!\/api\/).*/, (_, res) =>
      res.sendFile(resolve(dist, "index.html")),
    );
  }
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof z.ZodError)
      return res.status(400).json({
        error: "invalid_input",
        message: error.issues[0]?.message ?? "Check the supplied fields.",
      });
    if (error.type === "entity.parse.failed")
      return res
        .status(400)
        .json({ error: "invalid_json", message: "Send a valid JSON body." });
    if (error.type === "entity.too.large")
      return res.status(413).json({
        error: "input_limit",
        message: "The request body is too large.",
      });
    const expected = error instanceof AppError;
    const id = randomUUID();
    if (!expected)
      console.error("Workspace request failed", {
        requestId: id,
        name: error.name,
      });
    res.status(expected ? error.status : 500).json({
      error: expected ? error.code : "internal_error",
      message: expected ? error.message : "The request could not be completed.",
      request_id: id,
    });
  });
  return app;
}
