import { createHash, timingSafeEqual } from "node:crypto";
import express from "express";
import { inTransaction } from "./db.js";
import { MAX_DOCUMENT_BYTES } from "./documents.js";
import { HttpError } from "./errors.js";

const FLOW_FIELDS = [
  "buyer_mandate",
  "supplier_mandate",
  "supplier_opening_quote",
  "buyer_name",
  "supplier_name",
  "max_rounds",
  "part_number",
  "item_specification",
  "buyer_signatory",
  "supplier_signatory",
  "agreement_start_date",
  "unit_weight_lb",
];
const DOCUMENT_NAMES = ["buyer_brief", "supplier_brief", "draft_agreement"];
const CLAIM_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OUTCOMES = new Set(["PRELIMINARY_AGREEMENT", "ESCALATION_REQUIRED"]);
const ZIP_LOCAL_HEADER = 0x04034b50;

function digest(value) {
  return createHash("sha256").update(value).digest();
}

function badRequest(message) {
  return new HttpError(400, "invalid_request", message);
}

export function requireBridgeToken(expectedToken) {
  const expected = digest(expectedToken);
  return (req, res, next) => {
    const token = /^Bearer ([^\s]+)$/i.exec(req.get("authorization") ?? "")?.[1];
    if (!token || !timingSafeEqual(digest(token), expected)) {
      res.set("WWW-Authenticate", "Bearer");
      return next(new HttpError(401, "unauthorized", "Valid bridge credentials are required"));
    }
    res.set("Cache-Control", "no-store");
    next();
  };
}

function readDocument(value, field) {
  if (typeof value !== "string") {
    throw badRequest(`${field} must be a base64-encoded .docx file`);
  }

  const base64 = value.replace(/[\r\n]/g, "");
  if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(base64)) {
    throw badRequest(`${field} must be a base64-encoded .docx file`);
  }

  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > MAX_DOCUMENT_BYTES) {
    throw new HttpError(413, "document_too_large", `${field} exceeds the 6 MiB limit`);
  }
  if (base64 !== bytes.toString("base64") ||
      bytes.length < 4 || bytes.readUInt32LE() !== ZIP_LOCAL_HEADER) {
    throw badRequest(`${field} must be a base64-encoded .docx file`);
  }
  return bytes;
}

function readClaim(body) {
  const { requisition_id, claim_token } = body ?? {};
  if (typeof requisition_id !== "string" || !requisition_id || requisition_id.includes("\0") ||
      typeof claim_token !== "string" || !CLAIM_UUID.test(claim_token)) {
    throw badRequest("A requisition_id and UUID claim_token are required");
  }
  return { requisition_id, claim_token: claim_token.toLowerCase() };
}

function readCompletion(body) {
  const claim = readClaim(body);
  const {
    outcome, rounds_used, final_terms = null, escalation_reason = null, documents,
  } = body;

  if (!OUTCOMES.has(outcome) || !Number.isInteger(rounds_used) ||
      rounds_used < 0 || rounds_used > 10) {
    throw badRequest("A valid outcome and rounds_used are required");
  }
  if ([final_terms, escalation_reason].some((value) =>
    value !== null && (typeof value !== "string" || value.includes("\0")))) {
    throw badRequest("final_terms and escalation_reason must be strings without null characters or null");
  }

  const files = DOCUMENT_NAMES.map((name) => readDocument(documents?.[name], name));
  const fingerprint = digest(JSON.stringify([
    outcome, final_terms, escalation_reason, rounds_used,
    ...files.map((file) => digest(file).toString("hex")),
  ])).toString("hex");

  return {
    ...claim,
    outcome,
    final_terms,
    escalation_reason,
    rounds_used,
    files,
    fingerprint,
  };
}

export async function claimNegotiations(pool, limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw badRequest("limit must be an integer from 1 to 50");
  }
  const { rows } = await pool.query(`
    WITH pending AS (
      SELECT requisition_id
      FROM requisitions
      WHERE status = 'QUEUED_FOR_NEGOTIATION'
      ORDER BY created_at, requisition_id
      LIMIT $1
      FOR UPDATE SKIP LOCKED
    ), claimed AS (
      UPDATE requisitions AS r
      SET status = 'NEGOTIATING', claim_token = gen_random_uuid(), claimed_at = now()
      FROM pending
      WHERE r.requisition_id = pending.requisition_id
      RETURNING r.requisition_id, r.claim_token, r.created_at, r.buyer_mandate,
        r.supplier_mandate, r.supplier_opening_quote, r.buyer_name, r.supplier_name,
        r.max_rounds, r.part_number, r.item_specification, r.buyer_signatory,
        r.supplier_signatory, r.agreement_start_date::text AS agreement_start_date,
        r.unit_weight_lb
    )
    SELECT * FROM claimed ORDER BY created_at, requisition_id
  `, [limit]);

  return rows.map((row) => ({
    requisition_id: row.requisition_id,
    claim_token: row.claim_token,
    inputs: Object.fromEntries(FLOW_FIELDS.filter((field) => row[field] !== null)
      .map((field) => [field, row[field]])),
  }));
}

async function enqueueEvents(client, requisition, completion) {
  const {
    requisition_id, callback_url, supplier_org_id, renegotiated_from_id,
  } = requisition;
  if (!callback_url) return;

  const [event, data] = renegotiated_from_id
    ? ["negotiation.renegotiation_started", { renegotiated_from_id }]
    : ["negotiation.quote_received", { supplier_org_id }];
  const { outcome, final_terms, escalation_reason, rounds_used } = completion;

  await client.query(`
    INSERT INTO webhook_outbox (requisition_id, callback_url, event, data)
    VALUES ($1, $2, $3, $4), ($1, $2, 'negotiation.completed', $5)
  `, [
    requisition_id, callback_url, event, data,
    { outcome, final_terms, escalation_reason, rounds_used },
  ]);
}

async function saveCompletion(pool, documents, completion) {
  const {
    requisition_id, claim_token, fingerprint, outcome,
    final_terms, escalation_reason, rounds_used, files,
  } = completion;
  return inTransaction(pool, async (client) => {
    const { rows: [requisition] } = await client.query(`
      SELECT claim_token, completion_fingerprint, status, callback_url, supplier_org_id,
        renegotiated_from_id, max_rounds, requisition_id
      FROM requisitions
      WHERE requisition_id = $1
      FOR UPDATE
    `, [requisition_id]);

    if (!requisition) {
      throw new HttpError(404, "not_found", "Requisition not found");
    }
    if (requisition.claim_token !== claim_token) {
      throw new HttpError(409, "invalid_claim", "The claim does not match this requisition");
    }
    if (requisition.completion_fingerprint === fingerprint) {
      return requisition.status;
    }
    if (requisition.status !== "NEGOTIATING") {
      throw new HttpError(409, "invalid_state", "This requisition has already been completed");
    }
    if (rounds_used > requisition.max_rounds) {
      throw badRequest("rounds_used exceeds the requisition's max_rounds");
    }

    const paths = DOCUMENT_NAMES.map((name) => `${requisition_id}/${claim_token}/${name}.docx`);
    // Finish every upload before releasing the row lock, including after a partial failure.
    const uploads = await Promise.allSettled(
      paths.map(async (path, index) => documents.upload(path, files[index])),
    );
    const failure = uploads.find(({ status }) => status === "rejected");
    if (failure) throw failure.reason;

    const { rows: [{ status }] } = await client.query(`
      UPDATE requisitions
      SET status = 'AWAITING_HUMAN_REVIEW', outcome = $2, final_terms = $3,
        escalation_reason = $4, rounds_used = $5, buyer_brief_path = $6,
        supplier_brief_path = $7, draft_agreement_path = $8, completion_fingerprint = $9
      WHERE requisition_id = $1
      RETURNING status
    `, [requisition_id, outcome, final_terms, escalation_reason, rounds_used, ...paths, fingerprint]);
    await enqueueEvents(client, requisition, completion);
    return status;
  });
}

export async function completeNegotiation(pool, documents, body) {
  return saveCompletion(pool, documents, readCompletion(body));
}

export async function recordNegotiationFailure(pool, body) {
  const { requisition_id, claim_token } = readClaim(body);
  const { error = null } = body;
  if (error !== null && (typeof error !== "string" || error.includes("\0"))) {
    throw badRequest("error must be a string without null characters or null");
  }

  return inTransaction(pool, async (client) => {
    const { rows: [requisition] } = await client.query(`
      SELECT claim_token, status
      FROM public.requisitions
      WHERE requisition_id = $1
      FOR UPDATE
    `, [requisition_id]);
    if (!requisition) {
      throw new HttpError(404, "not_found", "Requisition not found");
    }

    const { rows: [previous] } = await client.query(`
      SELECT error FROM public.negotiation_failures
      WHERE requisition_id = $1 AND claim_token = $2
    `, [requisition_id, claim_token]);
    if (previous) {
      if (previous.error !== error) {
        throw new HttpError(409, "conflicting_failure", "A different failure was recorded for this claim");
      }
      return requisition.status;
    }

    if (requisition.claim_token !== claim_token) {
      throw new HttpError(409, "invalid_claim", "The claim does not match this requisition");
    }
    if (requisition.status !== "NEGOTIATING") {
      throw new HttpError(409, "invalid_state", "This requisition is no longer negotiating");
    }

    await client.query(`
      INSERT INTO public.negotiation_failures (requisition_id, claim_token, error)
      VALUES ($1, $2, $3)
    `, [requisition_id, claim_token, error]);
    return requisition.status;
  });
}

export function createBridgeRouter({ pool, bridgeToken, documents, scheduleWebhooks }) {
  const router = express.Router();
  router.use(requireBridgeToken(bridgeToken));

  router.head("/pending-negotiations", (_req, res) => res.set("Allow", "GET").sendStatus(405));
  router.get("/pending-negotiations", async (req, res) => {
    const { limit = "1" } = req.query;
    if (typeof limit !== "string" || !/^(?:[1-9]|10)$/.test(limit)) {
      throw badRequest("limit must be an integer from 1 to 10");
    }
    const negotiations = await claimNegotiations(pool, Number(limit));
    scheduleWebhooks?.();
    res.json({ negotiations });
  });

  router.post("/negotiation-completed", express.json({ limit: "26mb" }), async (req, res) => {
    const status = await completeNegotiation(pool, documents, req.body);
    scheduleWebhooks?.();
    res.json({ requisition_id: req.body.requisition_id, status });
  });

  return router;
}
