import { HttpError } from './errors.js';
import { supabaseHeaders } from './supabase.js';

const domainErrors = {
  400: ['invalid_request', 'VALIDATION_ERROR'],
  404: ['not_found', 'INVALID_CLAIM'],
  409: ['conflict', 'invalid_claim', 'invalid_state', 'conflicting_failure',
    'INVALID_CLAIM', 'RUN_ID_CONFLICT', 'CLAIM_ALREADY_COMPLETED'],
};

function databaseUnavailable(operation, status, code) {
  console.error('Supabase database request failed', { operation, status, code });
  return new HttpError(503, 'database_unavailable', 'Negotiation database is unavailable.');
}

export function createDatabase({ supabaseUrl, supabaseServiceKey }, request = fetch) {
  const baseUrl = new URL('/rest/v1/rpc/', supabaseUrl);
  const headers = { ...supabaseHeaders(supabaseServiceKey), 'content-type': 'application/json' };

  return {
    async rpc(operation, args = {}) {
      let response;
      let data;
      try {
        response = await request(new URL(encodeURIComponent(operation), baseUrl), {
          method: 'POST',
          headers,
          body: JSON.stringify(args),
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
        data = response.status === 204 ? null : await response.json();
      } catch {
        throw databaseUnavailable(operation, response?.status);
      }
      if (response.ok) return data;

      if (data?.code === `PT${response.status}` && domainErrors[response.status]?.includes(data.details)
          && typeof data.message === 'string') {
        throw new HttpError(response.status, data.details, data.message);
      }
      const code = typeof data?.code === 'string' && /^[A-Z0-9]{5,8}$/.test(data.code) ? data.code : undefined;
      throw databaseUnavailable(operation, response.status, code);
    },
  };
}
