import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Router } from 'express';
import { requireScope } from './auth.js';
import * as schemas from './contracts.js';
import { DOCX_MEDIA_TYPE } from './documents.js';
import { HttpError } from './errors.js';

const documentTypes = new Map([
  ['buyer-brief', { column: 'buyer_brief_path', scope: 'buyer' }],
  ['supplier-brief', { column: 'supplier_brief_path', scope: 'supplier' }],
  ['draft-agreement', { column: 'draft_agreement_path' }],
]);

function missing() {
  return new HttpError(404, 'not_found', 'Requisition or document not found.');
}

function findRequisition(database, id, party) {
  return database.rpc('negotiator_get_requisition', {
    p_requisition_id: id,
    p_org_id: party.org_id,
    p_scope: party.scope,
  });
}

function documentUrl(row, scope, kind, publicBaseUrl) {
  const type = documentTypes.get(kind);
  if (!row[type.column] || (type.scope && type.scope !== scope)) return null;
  return `${publicBaseUrl}/v1/requisitions/${encodeURIComponent(row.requisition_id)}/documents/${kind}`;
}

function result(row, party, publicBaseUrl) {
  const {
    buyer_brief_path, supplier_brief_path, draft_agreement_path, buyer_opening_ask,
    closed_from_status, successor_requisition_id, ...publicFields
  } = row;
  return {
    ...publicFields,
    updated_at: new Date(row.updated_at).toISOString(),
    ...(buyer_opening_ask === null ? {} : { buyer_opening_ask }),
    ...(closed_from_status ? { closed_from_status } : {}),
    ...(successor_requisition_id ? { successor_requisition_id } : {}),
    buyer_brief_url: documentUrl(row, party.scope, 'buyer-brief', publicBaseUrl),
    supplier_brief_url: documentUrl(row, party.scope, 'supplier-brief', publicBaseUrl),
    draft_agreement_url: documentUrl(row, party.scope, 'draft-agreement', publicBaseUrl),
  };
}

export function createRequisitionOperations({ database, publicBaseUrl }) {
  async function submitRequisition({ party, body }) {
    requireScope(party, 'buyer');
    const input = schemas.parse(schemas.createRequisition, body);
    if (input.buyer_org_id !== party.org_id) {
      throw new HttpError(403, 'forbidden', 'buyer_org_id must match the authenticated organization.');
    }
    const submitted = await database.rpc('negotiator_create_requisition', { p_input: input });
    return { ...submitted, created_at: new Date(submitted.created_at).toISOString() };
  }

  async function getRequisition({ party, requisitionId }) {
    const id = schemas.parse(schemas.requisitionId, requisitionId);
    const row = await findRequisition(database, id, party);
    if (!row) throw missing();
    return result(row, party, publicBaseUrl);
  }

  async function submitSupplierQuote({ party, requisitionId, body }) {
    requireScope(party, 'supplier');
    const id = schemas.parse(schemas.requisitionId, requisitionId);
    const quote = schemas.parse(schemas.supplierQuote, body);
    const row = await database.rpc('negotiator_submit_quote', {
      p_requisition_id: id,
      p_org_id: party.org_id,
      p_mandate: quote.supplier_mandate,
      p_opening_quote: quote.supplier_opening_quote,
      p_signatory: quote.supplier_signatory ?? null,
    });
    return result(row, party, publicBaseUrl);
  }

  async function submitDecision({ party, requisitionId, idempotencyKey, body }) {
    const id = schemas.parse(schemas.requisitionId, requisitionId);
    const key = schemas.parse(schemas.idempotencyKey, idempotencyKey);
    const decision = schemas.parse(schemas.decision, body);
    const fingerprint = createHash('sha256').update(JSON.stringify([
      party.scope, decision.decision, decision.comment, decision.updated_mandate,
    ])).digest('hex');
    return database.rpc('negotiator_submit_decision', {
      p_requisition_id: id,
      p_org_id: party.org_id,
      p_scope: party.scope,
      p_key: key,
      p_fingerprint: fingerprint,
      p_decision: decision.decision,
      p_comment: decision.comment ?? null,
      p_updated_mandate: decision.updated_mandate ?? null,
    });
  }

  async function closeRequisition({ party, requisitionId }) {
    const id = schemas.parse(schemas.requisitionId, requisitionId);
    const row = await database.rpc('negotiator_close_requisition', {
      p_requisition_id: id,
      p_org_id: party.org_id,
      p_scope: party.scope,
    });
    return result(row, party, publicBaseUrl);
  }

  async function restartRequisition({ party, requisitionId }) {
    const id = schemas.parse(schemas.requisitionId, requisitionId);
    return database.rpc('negotiator_restart_requisition', {
      p_requisition_id: id,
      p_org_id: party.org_id,
      p_scope: party.scope,
    });
  }

  return { submitRequisition, getRequisition, submitSupplierQuote, submitDecision, closeRequisition, restartRequisition };
}

export function createRequisitionRouter({ database, documents, operations }) {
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
    const rows = await database.rpc('negotiator_list_requisitions', {
      p_org_id: req.party.org_id,
      p_scope: req.party.scope,
      p_status: query.status ?? null,
    });
    res.json({ requisitions: rows.map((row) => ({ ...row, updated_at: new Date(row.updated_at).toISOString() })) });
  });

  router.get('/requisitions/:id', async (req, res) => {
    res.json(await operations.getRequisition({ party: req.party, requisitionId: req.params.id }));
  });

  router.post('/requisitions/:id/quote', async (req, res) => {
    res.json(await operations.submitSupplierQuote({ party: req.party, requisitionId: req.params.id, body: req.body }));
  });

  router.post('/requisitions/:id/close', async (req, res) => {
    res.json(await operations.closeRequisition({ party: req.party, requisitionId: req.params.id }));
  });

  router.post('/requisitions/:id/restart', async (req, res) => {
    res.json(await operations.restartRequisition({ party: req.party, requisitionId: req.params.id }));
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
    const row = await findRequisition(database, id, req.party);
    const path = row?.[type.column];
    if (!path) throw missing();
    const download = await documents.download(path);
    res.set('X-Content-Type-Options', 'nosniff');
    res.attachment(`${kind}.docx`);
    res.type(DOCX_MEDIA_TYPE);
    await pipeline(Readable.fromWeb(download.body), res);
  });

  return router;
}
