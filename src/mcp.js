import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import * as contracts from './contracts.js';
import { HttpError } from './errors.js';

function requisitionPath(id) {
  return `/v1/requisitions/${encodeURIComponent(id)}`;
}

function result(message, isError = false, structuredContent) {
  return {
    content: [{ type: 'text', text: message }],
    ...(isError ? { isError } : { structuredContent }),
  };
}

function createMcpServer(callRest) {
  const server = new McpServer({ name: 'negotiation-api', version: '1.0.0' });
  server.registerTool('submit_requisition', {
    description: 'Submit a buyer mandate and open a new requisition.',
    inputSchema: contracts.createRequisition,
  }, (input) => callRest('/v1/requisitions', { method: 'POST', body: input }));

  server.registerTool('submit_supplier_quote', {
    description: 'Submit the supplier mandate and opening quote for a requisition.',
    inputSchema: contracts.supplierQuote.extend({ requisition_id: contracts.requisitionId }),
  }, ({ requisition_id, ...body }) => callRest(`${requisitionPath(requisition_id)}/quote`, { method: 'POST', body }));

  server.registerTool('get_negotiation_result', {
    description: 'Read the current status and available final outcome and documents.',
    inputSchema: z.object({ requisition_id: contracts.requisitionId }),
    annotations: { readOnlyHint: true },
  }, ({ requisition_id }) => callRest(requisitionPath(requisition_id)));

  server.registerTool('submit_decision', {
    description: 'Record a human decision to approve the finished outcome or start a new attempt.',
    inputSchema: z.object({
      requisition_id: contracts.requisitionId,
      idempotency_key: contracts.idempotencyKey,
      decision: z.enum(['approve', 'renegotiate']),
      comment: z.string().optional(),
      updated_mandate: z.string().optional(),
    }),
  }, ({ requisition_id, idempotency_key, ...body }) => callRest(
    `${requisitionPath(requisition_id)}/decision`,
    { method: 'POST', body, idempotencyKey: idempotency_key },
  ));
  return server;
}

export function createMcpHandler({ publicBaseUrl }) {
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
    // Use this server's socket, so a proxy or caller cannot supply the REST destination.
    const { localAddress, localPort } = req.socket;
    const host = localAddress.includes(':') ? `[${localAddress}]` : localAddress;
    const restOrigin = `http://${host}:${localPort}`;
    const callRest = async (path, { method = 'GET', body, idempotencyKey } = {}) => {
      const headers = { Authorization: req.get('Authorization') };
      if (body) headers['Content-Type'] = 'application/json';
      if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

      try {
        const response = await fetch(new URL(path, restOrigin), {
          method,
          headers,
          body: body && JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(25_000),
        });
        const payload = await response.json();
        return result(JSON.stringify(payload), !response.ok, payload);
      } catch {
        return result('The negotiation REST API is unavailable.', true);
      }
    };

    const server = createMcpServer(callRest);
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
