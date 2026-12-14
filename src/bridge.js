import { createHash, timingSafeEqual } from "node:crypto";
import express from "express";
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

export async function claimNegotiations(database, limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw badRequest("limit must be an integer from 1 to 50");
  }
  const rows = await database.rpc("negotiator_claim_negotiations", { p_limit: limit });

  return rows.map((row) => ({
    requisition_id: row.requisition_id,
    claim_token: row.claim_token,
    inputs: Object.fromEntries(FLOW_FIELDS.filter((field) => row[field] !== null)
      .map((field) => [field, row[field]])),
  }));
}

export async function completeNegotiation(database, documents, body) {
  const {
    requisition_id, claim_token, fingerprint, outcome,
    final_terms, escalation_reason, rounds_used, files,
  } = readCompletion(body);
  const args = {
    p_requisition_id: requisition_id,
    p_claim_token: claim_token,
    p_fingerprint: fingerprint,
    p_outcome: outcome,
    p_final_terms: final_terms,
    p_escalation_reason: escalation_reason,
    p_rounds_used: rounds_used,
  };
  const existing = await database.rpc("negotiator_complete_requisition", { ...args, p_document_paths: null });
  if (existing !== null) return existing;

  // A different completion gets its own paths, so competing uploads preserve the accepted files.
  const paths = DOCUMENT_NAMES.map((name) => `${requisition_id}/${claim_token}/${fingerprint}/${name}.docx`);
  const uploads = await Promise.allSettled(
    paths.map(async (path, index) => documents.upload(path, files[index])),
  );
  const failure = uploads.find(({ status }) => status === "rejected");
  if (failure) throw failure.reason;

  return database.rpc("negotiator_complete_requisition", { ...args, p_document_paths: paths });
}

export async function recordNegotiationFailure(database, body) {
  const { requisition_id, claim_token } = readClaim(body);
  const { error = null } = body;
  if (error !== null && (typeof error !== "string" || error.includes("\0"))) {
    throw badRequest("error must be a string without null characters or null");
  }
  return database.rpc("negotiator_record_failure", {
    p_requisition_id: requisition_id,
    p_claim_token: claim_token,
    p_error: error,
  });
}

export function createBridgeRouter({ database, bridgeToken, documents, scheduleWebhooks }) {
  const router = express.Router();
  router.use(requireBridgeToken(bridgeToken));

  router.head("/pending-negotiations", (_req, res) => res.set("Allow", "GET").sendStatus(405));
  router.get("/pending-negotiations", async (req, res) => {
    const { limit = "1" } = req.query;
    if (typeof limit !== "string" || !/^(?:[1-9]|10)$/.test(limit)) {
      throw badRequest("limit must be an integer from 1 to 10");
    }
    const negotiations = await claimNegotiations(database, Number(limit));
    scheduleWebhooks?.();
    res.json({ negotiations });
  });

  router.post("/negotiation-completed", express.json({ limit: "26mb" }), async (req, res) => {
    const status = await completeNegotiation(database, documents, req.body);
    scheduleWebhooks?.();
    res.json({ requisition_id: req.body.requisition_id, status });
  });

  return router;
}
