import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { claimNegotiations, completeNegotiation, recordNegotiationFailure } from './bridge.js';
import { requisitionId } from './contracts.js';
import { HttpError } from './errors.js';

const claimToken = z.guid().describe('The claim token returned for this requisition.');
const optionalString = z.string().nullish();
const workspacePath = optionalString.describe('Optional Quick workspace metadata. The API stores documents from the supplied base64 content.');
const documentContent = z.string().describe('The base64-encoded contents of the generated Word document.');

const pendingItem = z.object({
  requisition_id: requisitionId,
  claim_token: claimToken,
  buyer_mandate: z.string(),
  supplier_mandate: z.string(),
  supplier_opening_quote: z.string(),
  buyer_name: z.string(),
  supplier_name: z.string(),
  max_rounds: z.number().int(),
  part_number: optionalString,
  item_specification: optionalString,
  buyer_signatory: optionalString,
  supplier_signatory: optionalString,
  agreement_start_date: z.iso.date().nullish(),
  unit_weight_lb: z.number().nullish(),
});

const resultInput = z.object({
  requisition_id: requisitionId,
  claim_token: claimToken,
  run_status: z.enum(['success', 'failed']).describe('The status from the Quick flow run.'),
  outcome: z.enum(['PRELIMINARY_AGREEMENT', 'ESCALATION_REQUIRED']).nullish().describe('Required for success.'),
  rounds_used: z.number().int().min(0).max(10).nullish().describe('Required for success.'),
  final_terms: optionalString,
  escalation_reason: optionalString,
  documents: z.object({
    buyer_brief: documentContent,
    supplier_brief: documentContent,
    draft_agreement: documentContent,
  }).nullish().describe('All three document contents are required for success.'),
  buyer_brief_path: workspacePath,
  supplier_brief_path: workspacePath,
  draft_agreement_path: workspacePath,
  error: optionalString.describe('The Quick flow error text when the run fails.'),
});

async function runTool(name, action) {
  try {
    const payload = await action();
    return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
  } catch (error) {
    const knownError = error instanceof HttpError;
    if (!knownError) console.error('Bridge MCP operation failed', { operation: name, code: error.code });
    const payload = knownError
      ? { error: error.error, message: error.message }
      : { error: 'internal_error', message: 'The request could not be completed.' };
    return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true };
  }
}

function createBridgeMcpServer({ database, documents, scheduleWebhooks }) {
  const server = new McpServer({ name: 'negotiation-bridge-internal', version: '1.0.0' });

  server.registerTool('get_pending_negotiations', {
    description: 'Claim queued negotiations for the published Quick flow. Save the requisition ID and claim token for write-back. Pass the remaining fields as the flow inputs.',
    inputSchema: z.object({ limit: z.number().int().min(1).max(50).default(10) }),
    outputSchema: z.object({ pending: z.array(pendingItem), count: z.number().int().min(0) }),
  }, ({ limit }) => runTool('get_pending_negotiations', async () => {
    const claims = await claimNegotiations(database, limit);
    scheduleWebhooks?.();
    const pending = claims.map(({ requisition_id, claim_token, inputs }) => ({ requisition_id, claim_token, ...inputs }));
    return { pending, count: pending.length };
  }));

  server.registerTool('submit_negotiation_result', {
    description: 'Record a finished Quick flow run against its claim. On success, read the Buyer Brief, Supplier Brief, and Draft Agreement from the Quick run workspace and send each file as base64 in documents, together with outcome and rounds_used. On failure, send the claim and the flow error.',
    inputSchema: resultInput,
    outputSchema: z.object({ acknowledged: z.literal(true), requisition_status: z.string() }),
  }, (body) => runTool('submit_negotiation_result', async () => {
    const requisition_status = body.run_status === 'success'
      ? await completeNegotiation(database, documents, body)
      : await recordNegotiationFailure(database, body);
    scheduleWebhooks?.();
    return { acknowledged: true, requisition_status };
  }));
  return server;
}

export function createBridgeMcpHandler({ database, documents, publicBaseUrl, scheduleWebhooks }) {
  return async (req, res) => {
    const origin = req.get('Origin');
    if (origin && origin !== publicBaseUrl) {
      throw new HttpError(403, 'forbidden', 'Unrecognized MCP request origin.');
    }
    if (req.method !== 'POST') {
      res.set('Allow', 'POST').status(405).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed.' },
        id: null,
      });
      return;
    }

    const server = createBridgeMcpServer({ database, documents, scheduleWebhooks });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.once('close', () => {
      void server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
}
