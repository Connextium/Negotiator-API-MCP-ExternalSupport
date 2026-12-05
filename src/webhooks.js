import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

const WEBHOOK_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 8;

const blockedIpv4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
]) {
  blockedIpv4.addSubnet(address, prefix);
}
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
const blockedIpv6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
]) {
  blockedIpv6.addSubnet(address, prefix, "ipv6");
}

function parseCallbackUrl(value) {
  if (typeof value !== "string") return null;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) {
    return null;
  }
  const hostname = url.hostname.replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (!hostname.includes(".") || isIP(hostname)) return null;
  return url;
}

export function isAllowedCallbackUrl(value) {
  return parseCallbackUrl(value) !== null;
}

function isPublicAddress({ address, family }) {
  if (family === 4) return !blockedIpv4.check(address);
  return family === 6 && globalIpv6.check(address, "ipv6") &&
    !blockedIpv6.check(address, "ipv6");
}

async function resolveCallback(hostname, signal) {
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const addresses = await Promise.race([lookup(hostname, { all: true }), aborted]);
    if (addresses.length === 0 || addresses.some((entry) => !isPublicAddress(entry))) {
      throw new Error("Webhook host must resolve to public addresses");
    }
    return addresses.find(({ family }) => family === 4) ?? addresses[0];
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function signEvent({ event, requisition_id, data }, secret) {
  const payload = JSON.stringify({ event, requisition_id, data });
  const signature = createHmac("sha256", secret).update(payload).digest("hex");
  return { body: `${payload.slice(0, -1)},"signature":"${signature}"}`, signature };
}

export function deriveWebhookSigningKey(masterSecret, buyerOrgId) {
  if (!masterSecret || typeof buyerOrgId !== "string" || !buyerOrgId) {
    throw new Error("The webhook master secret and buyer organization ID are required");
  }
  return createHmac("sha256", masterSecret)
    .update(`negotiation:webhook:${buyerOrgId}`)
    .digest("hex");
}

async function sendWebhook(event, secret) {
  const url = parseCallbackUrl(event.callback_url);
  if (!url) throw new Error("Invalid webhook URL");

  const signal = AbortSignal.timeout(WEBHOOK_TIMEOUT_MS);
  const pinned = await resolveCallback(url.hostname, signal);
  const { body, signature } = signEvent(event, secret);
  await new Promise((resolve, reject) => {
    const req = request(url, {
      method: "POST",
      signal,
      // Keep TLS host verification while forcing the socket to the validated address.
      agent: false,
      family: pinned.family,
      lookup(_hostname, options, callback) {
        if (options.all) return callback(null, [pinned]);
        callback(null, pinned.address, pinned.family);
      },
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        "x-signature": signature,
      },
    }, (response) => {
      response.destroy();
      if (response.statusCode >= 200 && response.statusCode < 300) resolve();
      else reject(new Error("Webhook endpoint returned a non-success status"));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function claimEvent(pool) {
  const { rows: [event] } = await pool.query(`
    WITH candidate AS (
      SELECT e.id
      FROM webhook_outbox AS e
      WHERE e.delivered_at IS NULL AND e.failed_at IS NULL
        AND e.next_attempt_at <= now()
        AND (e.lease_expires_at IS NULL OR e.lease_expires_at <= now())
        AND NOT EXISTS (
          SELECT 1
          FROM webhook_outbox AS earlier
          WHERE earlier.requisition_id = e.requisition_id
            AND earlier.id < e.id
            AND earlier.delivered_at IS NULL AND earlier.failed_at IS NULL
        )
      ORDER BY e.next_attempt_at, e.id
      LIMIT 1
      FOR UPDATE OF e SKIP LOCKED
    ), leased AS (
      UPDATE webhook_outbox AS e
      SET lease_token = gen_random_uuid(), lease_expires_at = now() + interval '30 seconds'
      FROM candidate
      WHERE e.id = candidate.id
      RETURNING e.id, e.lease_token, e.requisition_id, e.callback_url, e.event, e.data, e.attempts
    )
    SELECT leased.*, requisitions.buyer_org_id
    FROM leased JOIN requisitions USING (requisition_id)
  `);
  return event;
}

async function recordDelivery(pool, event, delivered) {
  const attempts = event.attempts + 1;
  const backoffSeconds = 5 * 2 ** (attempts - 1);
  await pool.query(`
    UPDATE webhook_outbox
    SET attempts = $3, lease_token = NULL, lease_expires_at = NULL,
      delivered_at = CASE WHEN $4 THEN now() END,
      failed_at = CASE WHEN $5 THEN now() END,
      next_attempt_at = now() + $6::integer * interval '1 second'
    WHERE id = $1 AND lease_token = $2
  `, [event.id, event.lease_token, attempts, delivered, !delivered && attempts >= MAX_ATTEMPTS, backoffSeconds]);
}

export async function drainWebhookOutbox({
  pool, webhookSecret, deliver = sendWebhook, limit = 10, signal,
}) {
  let attempted = 0;
  while (!signal?.aborted && attempted < limit) {
    const event = await claimEvent(pool);
    if (!event) break;
    const key = Buffer.from(deriveWebhookSigningKey(webhookSecret, event.buyer_org_id), "hex");
    let delivered = false;
    try {
      await deliver(event, key);
      delivered = true;
    } catch {
      // Keep a failed delivery in the outbox until its next scheduled attempt.
    }
    await recordDelivery(pool, event, delivered);
    attempted += 1;
  }
  return attempted;
}

export function startWebhookWorker({
  pool, webhookSecret, deliver = sendWebhook, pollIntervalMs = 2_000,
}) {
  const controller = new AbortController();
  let running;

  function tick() {
    if (!controller.signal.aborted && !running) {
      running = drainWebhookOutbox({
        pool, webhookSecret, deliver, limit: Infinity, signal: controller.signal,
      })
        .catch(() => console.error("Could not process the webhook outbox"))
        .finally(() => { running = undefined; });
    }
  }

  const timer = setInterval(tick, pollIntervalMs);
  timer.unref();
  tick();

  return async () => {
    controller.abort();
    clearInterval(timer);
    await running;
  };
}
