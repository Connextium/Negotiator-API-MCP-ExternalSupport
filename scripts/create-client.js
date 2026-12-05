import { randomBytes } from 'node:crypto';
import { hashClientSecret } from '../src/auth.js';
import { databaseConfig } from '../src/config.js';
import { createPool } from '../src/db.js';

const [orgId, scope] = process.argv.slice(2);
if (!orgId?.trim() || !['buyer', 'supplier'].includes(scope) || process.argv.length !== 4) {
  console.error('Usage: npm run client:create -- <org-id> <buyer|supplier>');
  process.exit(1);
}

const pool = createPool(databaseConfig());
try {
  const clientId = `client_${randomBytes(16).toString('hex')}`;
  const clientSecret = randomBytes(32).toString('base64url');
  await pool.query(
    'INSERT INTO public.oauth_clients (client_id, org_id, scope, secret_hash) VALUES ($1, $2, $3, $4)',
    [clientId, orgId, scope, await hashClientSecret(clientSecret)],
  );
  console.log(JSON.stringify({ client_id: clientId, client_secret: clientSecret, org_id: orgId, scope }, null, 2));
} catch (error) {
  console.error('OAuth client creation failed', { code: error.code });
  process.exitCode = 1;
} finally {
  await pool.end();
}
