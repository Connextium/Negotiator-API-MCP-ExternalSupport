import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import * as contracts from './contracts.js';
import { HttpError } from './errors.js';

function createMcpServer(operations, party) {
  async function call(operation, input) {
    try {
      const payload = await operation({ ...input, party });
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    } catch (error) {
      const knownError = error instanceof HttpError;
      if (!knownError) console.error('MCP operation failed', { operation: operation.name, code: error.code });
      const payload = knownError
        ? { error: error.error, message: error.message }
        : { error: 'internal_error', message: 'The request could not be completed.' };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true };
    }
  }

  const server = new McpServer({ name: 'negotiation-api', version: '1.0.0' });
  server.registerTool('submit_requisition', {
    description: 'Submit a buyer mandate and open a new requisition.',
    inputSchema: contracts.createRequisition,
  }, (body) => call(operations.submitRequisition, { body }));

  server.registerTool('submit_supplier_quote', {
    description: 'Submit the supplier mandate and opening quote for a requisition.',
    inputSchema: contracts.supplierQuote.extend({ requisition_id: contracts.requisitionId }),
  }, ({ requisition_id, ...body }) => call(operations.submitSupplierQuote, { requisitionId: requisition_id, body }));

  server.registerTool('get_negotiation_result', {
    description: 'Read the current status, Quick flow run details, and available final outcome and documents.',
    inputSchema: z.object({ requisition_id: contracts.requisitionId }),
    annotations: { readOnlyHint: true },
  }, ({ requisition_id }) => call(operations.getRequisition, { requisitionId: requisition_id }));

  server.registerTool('submit_decision', {
    description: 'Record a human decision to approve the finished outcome or start a new attempt.',
    inputSchema: z.object({
      requisition_id: contracts.requisitionId,
      idempotency_key: contracts.idempotencyKey,
      decision: z.enum(['approve', 'renegotiate']),
      comment: z.string().optional(),
      updated_mandate: z.string().optional(),
    }),
  }, ({ requisition_id, idempotency_key, ...body }) => call(
    operations.submitDecision,
    { requisitionId: requisition_id, idempotencyKey: idempotency_key, body },
  ));
  return server;
}

export function createMcpHandler({ publicBaseUrl, operations }) {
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
    const server = createMcpServer(operations, req.party);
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
