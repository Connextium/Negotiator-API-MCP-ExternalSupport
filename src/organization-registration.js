import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { json } from 'express';
import { z } from 'zod';
import { hashClientSecret, verifyClientSecret } from './auth.js';
import { HttpError } from './errors.js';

const inputSchema = z.strictObject({
  org_id: z.uuid(),
  org_code: z.string().regex(/^[A-Z0-9-]{2,24}$/),
  name: z.string().trim().min(1).max(160),
  request_id: z.uuid(),
  scope: z.enum(['buyer', 'supplier']),
  environment: z.enum(['production', 'staging']).optional(),
});

// Only the trusted Companion gateway can provision organizations. This is separate
// from user sign-in, role access tokens and the Quick bridge credential.
export function createOrganizationRegistration({ database, organizationRegistrationToken, oauthTokenSecret }) {
  return [async (req, res, next) => {
    if (!organizationRegistrationToken) throw new HttpError(503, 'unavailable', 'Organization registration is not configured.');
    const actual = Buffer.from(req.get('Authorization') ?? '');
    const expected = Buffer.from(`Bearer ${organizationRegistrationToken}`);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new HttpError(401, 'unauthorized', 'Valid organization registration credentials are required.');
    }
    next();
  }, json({ limit: '8kb' }), async (req, res) => {
    const parsed = inputSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, 'invalid_request', 'Provide a valid organization ID, code, name, role, and registration request ID. Select production or staging when supplying an environment.');
    const input = parsed.data;
    // Stable receipt recovery without storing a recoverable plaintext credential.
    // Domain separation keeps this independent of access-token signing.
    const secret = createHmac('sha256', oauthTokenSecret)
      .update(JSON.stringify(['organization-role-client-v1', input.org_id, input.org_code, input.scope, input.request_id]))
      .digest('base64url');
    const result = await database.rpc('negotiator_register_organization', {
      p_org_id: input.org_id, p_org_code: input.org_code, p_name: input.name,
      p_request_id: input.request_id, p_scope: input.scope, p_client_id: `${input.scope}_${randomUUID()}`,
      p_secret_hash: await hashClientSecret(secret),
      ...(input.environment && { p_environment: input.environment }),
    });
    if (!await verifyClientSecret(secret, result.secret_hash)) {
      throw new HttpError(409, 'conflict', 'Registration recovery needs the original signing key. Contact the administrator.');
    }
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    res.status(201).json({ org_id: input.org_id, org_code: input.org_code,
      client_id: result.client_id, client_secret: secret, scope: input.scope,
      ...(input.environment && { environment: input.environment }) });
  }];
}
