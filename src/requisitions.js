import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Router } from 'express';
import { requireScope } from './auth.js';
import * as schemas from './contracts.js';
import { inTransaction } from './db.js';
import { DOCX_MEDIA_TYPE } from './documents.js';
import { HttpError } from './errors.js';

const documentTypes = new Map([
  ['buyer-brief', { column: 'buyer_brief_path', scope: 'buyer' }],
  ['supplier-brief', { column: 'supplier_brief_path', scope: 'supplier' }],
  ['draft-agreement', { column: 'draft_agreement_path' }],
]);
const summaryColumns = 'requisition_id, status, buyer_org_id, supplier_org_id, updated_at';
const resultColumns = `${summaryColumns}, buyer_opening_ask, outcome, final_terms, escalation_reason, rounds_used,
  buyer_brief_path, supplier_brief_path, draft_agreement_path, renegotiated_from_id`;
const inputColumns = [
  'buyer_org_id', 'supplier_org_id', 'buyer_mandate', 'buyer_opening_ask', 'buyer_name', 'supplier_name',
  'max_rounds', 'part_number', 'item_specification', 'buyer_signatory', 'agreement_start_date',
  'unit_weight_lb', 'callback_url',
];

function orgColumn(party) {
  return party.scope === 'buyer' ? 'buyer_org_id' : 'supplier_org_id';
}

function missing() {
  return new HttpError(404, 'not_found', 'Requisition or document not found.');
}

function conflict(message) {
  return new HttpError(409, 'conflict', message);
}

function approvalStatus(outcome) {
  return outcome === 'PRELIMINARY_AGREEMENT' ? 'AGREED' : 'WALKED_AWAY';
}

function documentUrl(row, scope, kind, publicBaseUrl) {
  const type = documentTypes.get(kind);
  if (!row[type.column] || (type.scope && type.scope !== scope)) return null;
  return `${publicBaseUrl}/v1/requisitions/${encodeURIComponent(row.requisition_id)}/documents/${kind}`;
}

function result(row, party, publicBaseUrl) {
  const { buyer_brief_path, supplier_brief_path, draft_agreement_path, buyer_opening_ask, ...publicFields } = row;
  return {
    ...publicFields,
    ...(buyer_opening_ask === null ? {} : { buyer_opening_ask }),
    buyer_brief_url: documentUrl(row, party.scope, 'buyer-brief', publicBaseUrl),
    supplier_brief_url: documentUrl(row, party.scope, 'supplier-brief', publicBaseUrl),
    draft_agreement_url: documentUrl(row, party.scope, 'draft-agreement', publicBaseUrl),
  };
}

async function decide(connection, { id, key, party, body }) {
  const { rows: [current] } = await connection.query(
    `SELECT status, outcome
     FROM public.requisitions WHERE requisition_id = $1 AND ${orgColumn(party)} = $2 FOR UPDATE`,
    [id, party.org_id],
  );
  if (!current) throw missing();

  const fingerprint = createHash('sha256').update(JSON.stringify([
    party.scope, body.decision, body.comment, body.updated_mandate,
  ])).digest('hex');
  const { rows: [existing] } = await connection.query(
    `SELECT request_fingerprint, response FROM public.idempotency_keys
     WHERE org_id = $1 AND requisition_id = $2 AND idempotency_key = $3`,
    [party.org_id, id, key],
  );
  if (existing) {
    if (existing.request_fingerprint !== fingerprint) {
      throw conflict('The idempotency key has already been used with a different decision.');
    }
    return existing.response;
  }
  if (current.status !== 'AWAITING_HUMAN_REVIEW') {
    throw conflict('Requisition is not awaiting human review.');
  }

  const response = { requisition_id: id, status: approvalStatus(current.outcome) };
  if (body.decision === 'renegotiate') {
    const buyerMandate = party.scope === 'buyer' ? '$2' : 'buyer_mandate';
    const supplierMandate = party.scope === 'supplier' ? '$2' : 'supplier_mandate';
    const newInputs = inputColumns.map((column) => column === 'buyer_mandate' ? buyerMandate : column);
    const { rows: [child] } = await connection.query(
      `INSERT INTO public.requisitions (
         ${inputColumns.join(', ')}, supplier_mandate, supplier_opening_quote, supplier_signatory,
         renegotiated_from_id, status
       )
       SELECT ${newInputs.join(', ')}, ${supplierMandate}, supplier_opening_quote, supplier_signatory,
              requisition_id, 'QUEUED_FOR_NEGOTIATION'
       FROM public.requisitions WHERE requisition_id = $1
       RETURNING requisition_id`,
      [id, body.updated_mandate],
    );
    response.status = 'RENEGOTIATING';
    response.new_requisition_id = child.requisition_id;
  }

  await connection.query(
    `UPDATE public.requisitions
     SET status = $2, decision_comment = $3, decision_org_id = $4, decided_at = now()
     WHERE requisition_id = $1`,
    [id, response.status, body.comment, party.org_id],
  );
  await connection.query(
    `INSERT INTO public.idempotency_keys (org_id, requisition_id, idempotency_key, request_fingerprint, response)
     VALUES ($1, $2, $3, $4, $5)`,
    [party.org_id, id, key, fingerprint, response],
  );
  return response;
}

export function createRequisitionOperations({ pool, publicBaseUrl }) {
  async function submitRequisition({ party, body }) {
    requireScope(party, 'buyer');
    const input = schemas.parse(schemas.createRequisition, body);
    if (input.buyer_org_id !== party.org_id) {
      throw new HttpError(403, 'forbidden', 'buyer_org_id must match the authenticated organization.');
    }
    const values = inputColumns.map((column) => input[column]);
    const placeholders = inputColumns.map((_, index) => `$${index + 1}`).join(', ');
    return inTransaction(pool, async (connection) => {
      const { rows: [submitted] } = await connection.query(
        `INSERT INTO public.requisitions (${inputColumns.join(', ')}) VALUES (${placeholders})
         RETURNING requisition_id, status, created_at`,
        values,
      );
      await connection.query(
        "UPDATE public.requisitions SET status = 'AWAITING_SUPPLIER_QUOTE' WHERE requisition_id = $1",
        [submitted.requisition_id],
      );
      return submitted;
    });
  }

  async function getRequisition({ party, requisitionId }) {
    const id = schemas.parse(schemas.requisitionId, requisitionId);
    const { rows: [row] } = await pool.query(
      `SELECT ${resultColumns} FROM public.requisitions WHERE requisition_id = $1 AND ${orgColumn(party)} = $2`,
      [id, party.org_id],
    );
    if (!row) throw missing();
    return result(row, party, publicBaseUrl);
  }

  async function submitSupplierQuote({ party, requisitionId, body }) {
    requireScope(party, 'supplier');
    const id = schemas.parse(schemas.requisitionId, requisitionId);
    const quote = schemas.parse(schemas.supplierQuote, body);
    const { rows: [row] } = await pool.query(
      `UPDATE public.requisitions
       SET supplier_mandate = $3, supplier_opening_quote = $4, supplier_signatory = $5,
           status = 'QUEUED_FOR_NEGOTIATION'
       WHERE requisition_id = $1 AND supplier_org_id = $2
         AND status IN ('SUBMITTED', 'AWAITING_SUPPLIER_QUOTE')
       RETURNING ${resultColumns}`,
      [id, party.org_id, quote.supplier_mandate, quote.supplier_opening_quote, quote.supplier_signatory],
    );
    if (!row) {
      const { rows: [current] } = await pool.query(
        'SELECT supplier_org_id FROM public.requisitions WHERE requisition_id = $1 AND supplier_org_id = $2',
        [id, party.org_id],
      );
      if (!current) throw missing();
      throw conflict('Requisition is not awaiting a supplier quote.');
    }
    return result(row, party, publicBaseUrl);
  }

  async function submitDecision({ party, requisitionId, idempotencyKey, body }) {
    const id = schemas.parse(schemas.requisitionId, requisitionId);
    const key = schemas.parse(schemas.idempotencyKey, idempotencyKey);
    const decision = schemas.parse(schemas.decision, body);
    return inTransaction(pool, (connection) => decide(connection, { id, key, party, body: decision }));
  }

  return { submitRequisition, getRequisition, submitSupplierQuote, submitDecision };
}

export function createRequisitionRouter({ pool, documents, operations }) {
  const router = Router();

  router.post('/requisitions', async (req, res) => {
    const created = await operations.submitRequisition({ party: req.party, body: req.body });
    res.status(201).json(created);
  });

  router.get('/requisitions', async (req, res) => {
    const query = schemas.parse(schemas.listRequisitions, req.query);
    if (query.party_org_id !== req.party.org_id) {
      throw new HttpError(403, 'forbidden', 'party_org_id must match the authenticated organization.');
    }
    const { rows } = await pool.query(
      `SELECT ${summaryColumns} FROM public.requisitions WHERE ${orgColumn(req.party)} = $1
       AND ($2::text IS NULL OR status = $2) ORDER BY updated_at DESC, requisition_id`,
      [req.party.org_id, query.status],
    );
    res.json({ requisitions: rows });
  });

  router.get('/requisitions/:id', async (req, res) => {
    res.json(await operations.getRequisition({ party: req.party, requisitionId: req.params.id }));
  });

  router.post('/requisitions/:id/quote', async (req, res) => {
    res.json(await operations.submitSupplierQuote({ party: req.party, requisitionId: req.params.id, body: req.body }));
  });

  router.post('/requisitions/:id/decision', async (req, res) => {
    res.json(await operations.submitDecision({
      party: req.party,
      requisitionId: req.params.id,
      idempotencyKey: req.get('Idempotency-Key'),
      body: req.body,
    }));
  });

  router.get('/requisitions/:id/documents/:kind', async (req, res) => {
    const id = schemas.parse(schemas.requisitionId, req.params.id);
    const kind = req.params.kind;
    const type = documentTypes.get(kind);
    if (!type || (type.scope && type.scope !== req.party.scope)) throw missing();
    const { rows: [row] } = await pool.query(
      `SELECT ${type.column} AS path
       FROM public.requisitions WHERE requisition_id = $1 AND ${orgColumn(req.party)} = $2`,
      [id, req.party.org_id],
    );
    if (!row?.path) throw missing();
    const download = await documents.download(row.path);
    res.set('X-Content-Type-Options', 'nosniff');
    res.attachment(`${kind}.docx`);
    res.type(DOCX_MEDIA_TYPE);
    await pipeline(Readable.fromWeb(download.body), res);
  });

  return router;
}
