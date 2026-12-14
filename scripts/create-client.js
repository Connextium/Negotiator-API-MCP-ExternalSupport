import { randomBytes } from 'node:crypto';
import { hashClientSecret } from '../src/auth.js';
import { supabaseConfig } from '../src/config.js';
import { createDatabase } from '../src/db.js';

const [orgId, scope] = process.argv.slice(2);
if (!orgId?.trim() || !['buyer', 'supplier'].includes(scope) || process.argv.length !== 4) {
  console.error('Usage: npm run client:create -- <org-id> <buyer|supplier>');
  process.exit(1);
}

const database = createDatabase(supabaseConfig());
try {
  const clientId = `client_${randomBytes(16).toString('hex')}`;
  const clientSecret = randomBytes(32).toString('base64url');
  await database.rpc('negotiator_create_oauth_client', {
    p_client_id: clientId,
    p_org_id: orgId,
    p_scope: scope,
    p_secret_hash: await hashClientSecret(clientSecret),
  });
  console.log(JSON.stringify({ client_id: clientId, client_secret: clientSecret, org_id: orgId, scope }, null, 2));
} catch (error) {
  console.error('OAuth client creation failed', { code: error.error ?? error.code });
  process.exitCode = 1;
}
