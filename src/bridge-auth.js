import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Router, urlencoded } from 'express';
import { clientCredentials } from './auth.js';
import { HttpError } from './errors.js';

const serviceClientId = 'negotiation-bridge';
const scope = 'bridge';
const tokenLifetime = 3600;

function digest(value) {
  return createHash('sha256').update(value).digest();
}

export function createBridgeAuth({ publicBaseUrl, bridgeToken, oauthTokenSecret }) {
  const router = Router();
  const resource = `${publicBaseUrl}/internal/mcp`;
  const metadataPath = '/.well-known/oauth-protected-resource/internal/mcp';
  const tokenPath = '/internal/oauth2/token';
  const secretDigest = digest(bridgeToken);
  const isBridgeSecret = (value) => typeof value === 'string' && timingSafeEqual(digest(value), secretDigest);
  const sign = (body) => createHmac('sha256', oauthTokenSecret).update('quick-bridge:').update(body).digest();

  router.get(metadataPath, (_req, res) => res.json({
    resource,
    authorization_servers: [publicBaseUrl],
    scopes_supported: [scope],
    bearer_methods_supported: ['header'],
  }));

  router.get('/.well-known/oauth-authorization-server', (_req, res) => res.json({
    issuer: publicBaseUrl,
    token_endpoint: `${publicBaseUrl}${tokenPath}`,
    grant_types_supported: ['client_credentials'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    scopes_supported: [scope],
    response_types_supported: [],
  }));

  router.post(tokenPath, urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    if (!req.is('application/x-www-form-urlencoded')) {
      throw new HttpError(400, 'invalid_request', 'Use application/x-www-form-urlencoded.');
    }
    const { grant_type: grant, scope: requestedScope, resource: requestedResource } = req.body ?? {};
    if (typeof grant !== 'string' || !grant) throw new HttpError(400, 'invalid_request', 'grant_type is required.');
    if (grant !== 'client_credentials') {
      throw new HttpError(400, 'unsupported_grant_type', 'Use the client_credentials grant.');
    }
    const { clientId, clientSecret } = clientCredentials(req);
    if (clientId !== serviceClientId || !isBridgeSecret(clientSecret)) {
      res.set('WWW-Authenticate', 'Basic realm="negotiation-bridge"');
      throw new HttpError(401, 'invalid_client', 'Invalid bridge client credentials.');
    }
    if (requestedScope !== undefined && requestedScope !== scope) {
      throw new HttpError(400, 'invalid_scope', 'This client has the bridge scope.');
    }
    if (requestedResource !== undefined && requestedResource !== resource) {
      throw new HttpError(400, 'invalid_target', 'This client is authorized for the internal MCP endpoint.');
    }

    const claims = {
      aud: resource,
      exp: Math.floor(Date.now() / 1000) + tokenLifetime,
      nonce: randomBytes(16).toString('base64url'),
    };
    const body = `nb1.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
    const token = `${body}.${sign(body).toString('base64url')}`;
    res.json({ access_token: token, token_type: 'Bearer', expires_in: tokenLifetime, scope });
  });

  function isServiceToken(value) {
    const token = /^(nb1\.[\w-]+)\.([\w-]{43})$/.exec(value ?? '');
    if (!token) return false;
    const signature = Buffer.from(token[2], 'base64url');
    if (signature.length !== 32 || !timingSafeEqual(sign(token[1]), signature)) return false;
    const { aud, exp } = JSON.parse(Buffer.from(token[1].slice(4), 'base64url').toString('utf8'));
    return aud === resource && Number.isSafeInteger(exp) && exp > Math.floor(Date.now() / 1000);
  }

  function authenticate(req, res, next) {
    const bearer = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '')?.[1];
    if (isBridgeSecret(bearer) || isServiceToken(bearer)) return next();
    res.set('WWW-Authenticate', `Bearer resource_metadata="${publicBaseUrl}${metadataPath}"`);
    throw new HttpError(401, 'unauthorized', 'Valid bridge credentials are required.');
  }

  return { router, authenticate };
}
