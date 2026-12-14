import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Router, urlencoded } from 'express';
import { HttpError } from './errors.js';

const deriveKey = promisify(scrypt);
const tokenLifetime = 3600;
const dummyHash = 'scrypt$00000000000000000000000000000000$' + '00'.repeat(64);

export async function hashClientSecret(secret) {
  const salt = randomBytes(16).toString('hex');
  const key = await deriveKey(secret, salt, 64);
  return `scrypt$${salt}$${key.toString('hex')}`;
}

export async function verifyClientSecret(secret, stored) {
  const [, salt, hash] = /^scrypt\$([a-f0-9]{32})\$([a-f0-9]{128})$/.exec(stored) ?? [];
  if (!salt) return false;
  const key = await deriveKey(secret, salt, 64);
  return timingSafeEqual(key, Buffer.from(hash, 'hex'));
}

function formDecode(value) {
  return decodeURIComponent(value.replaceAll('+', ' '));
}

export function clientCredentials(req) {
  const header = req.get('Authorization');
  const body = req.body ?? {};
  if (!header) {
    return { clientId: body.client_id, clientSecret: body.client_secret };
  }
  if (body.client_id !== undefined || body.client_secret !== undefined) {
    throw new HttpError(400, 'invalid_request', 'Use one client authentication method.');
  }
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header);
  if (match) {
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator >= 0) {
      try {
        return {
          clientId: formDecode(decoded.slice(0, separator)),
          clientSecret: formDecode(decoded.slice(separator + 1)),
        };
      } catch {
        // Invalid form encoding in the Basic credentials.
      }
    }
  }
  return {};
}

function isProvided(value) {
  return typeof value === 'string' && value.length > 0;
}

export function createAuth({ database, oauthTokenSecret }) {
  const tokenRouter = Router();
  const sign = (body) => createHmac('sha256', oauthTokenSecret).update(body).digest();

  tokenRouter.post('/token', urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    if (!req.is('application/x-www-form-urlencoded')) {
      throw new HttpError(400, 'invalid_request', 'Use application/x-www-form-urlencoded.');
    }
    const { grant_type: grantType, scope } = req.body ?? {};
    if (!isProvided(grantType)) {
      throw new HttpError(400, 'invalid_request', 'grant_type is required.');
    }
    if (grantType !== 'client_credentials') {
      throw new HttpError(400, 'unsupported_grant_type', 'Use the client_credentials grant.');
    }

    const { clientId, clientSecret } = clientCredentials(req);
    let client;
    if (isProvided(clientId) && isProvided(clientSecret) && !clientId.includes('\0')) {
      client = await database.rpc('negotiator_oauth_client', { p_client_id: clientId, p_include_secret: true });
      if (!await verifyClientSecret(clientSecret, client?.secret_hash ?? dummyHash)) client = undefined;
    }
    if (!client) {
      res.set('WWW-Authenticate', 'Basic realm="negotiation-api"');
      throw new HttpError(401, 'invalid_client', 'Invalid client credentials.');
    }
    const selectedScope = scope ?? client.scope;
    if (client.scope !== selectedScope) {
      throw new HttpError(400, 'invalid_scope', 'The requested scope is unavailable to this client.');
    }

    const payload = {
      clientId: client.client_id,
      scope: selectedScope,
      exp: Math.floor(Date.now() / 1000) + tokenLifetime,
      nonce: randomBytes(16).toString('base64url'),
    };
    const body = `na1.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
    const accessToken = `${body}.${sign(body).toString('base64url')}`;
    res.json({ access_token: accessToken, token_type: 'Bearer', expires_in: tokenLifetime, scope: selectedScope });
  });

  async function authenticate(req, res, next) {
    const token = /^Bearer (na1\.[\w-]+)\.([\w-]{43})$/i.exec(req.get('Authorization') ?? '');
    if (token) {
      const signature = Buffer.from(token[2], 'base64url');
      if (signature.length === 32 && timingSafeEqual(sign(token[1]), signature)) {
        const { clientId, exp, scope } = JSON.parse(Buffer.from(token[1].slice(4), 'base64url').toString('utf8'));
        if (Number.isSafeInteger(exp) && exp > Math.floor(Date.now() / 1000)) {
          const client = await database.rpc('negotiator_oauth_client', { p_client_id: clientId });
          const selectedScope = scope ?? client?.scope;
          if (client && client.scope === selectedScope) {
            req.party = { org_id: client.org_id, scope: selectedScope };
            req.integrationClientId = clientId;
            return next();
          }
        }
      }
    }
    res.set('WWW-Authenticate', 'Bearer realm="negotiation-api"');
    throw new HttpError(401, 'unauthorized', 'Missing or invalid access token.');
  }

  return { tokenRouter, authenticate };
}

export function requireScope(party, scope) {
  if (party.scope !== scope) {
    throw new HttpError(403, 'forbidden', `This operation requires the ${scope} scope.`, {
      'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${scope}"`,
    });
  }
}
