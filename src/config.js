function required(env, name) {
  if (!env[name]) throw new Error(`${name} is required.`);
  return env[name];
}

function secret(env, name) {
  const value = required(env, name);
  if (Buffer.byteLength(value) < 32) throw new Error(`${name} must be at least 32 bytes.`);
  return value;
}

export function supabaseConfig(env = process.env) {
  return {
    supabaseUrl: required(env, 'SUPABASE_URL'),
    supabaseServiceKey: env.SUPABASE_SERVICE_KEY || required(env, 'SUPABASE_SERVICE_ROLE_KEY'),
  };
}

export function serverConfig(env = process.env) {
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid port.');

  const deploymentHost = env.VERCEL_ENV === 'production'
    ? env.VERCEL_PROJECT_PRODUCTION_URL || env.VERCEL_URL
    : env.VERCEL_URL;
  const defaultOrigin = deploymentHost ? `https://${deploymentHost}` : `http://localhost:${port}`;
  const publicBaseUrl = new URL(env.PUBLIC_BASE_URL || defaultOrigin);
  if (!['https:', 'http:'].includes(publicBaseUrl.protocol) || publicBaseUrl.pathname !== '/'
      || publicBaseUrl.search || publicBaseUrl.hash || publicBaseUrl.username || publicBaseUrl.password) {
    throw new Error('PUBLIC_BASE_URL must be an HTTP(S) origin.');
  }

  return {
    ...supabaseConfig(env),
    port,
    publicBaseUrl: publicBaseUrl.origin,
    oauthTokenSecret: secret(env, 'OAUTH_TOKEN_SECRET'),
    organizationRegistrationToken: env.ORGANIZATION_REGISTRATION_TOKEN ? secret(env, 'ORGANIZATION_REGISTRATION_TOKEN') : undefined,
    bridgeToken: secret(env, 'QUICK_BRIDGE_TOKEN'),
    webhookSecret: secret(env, 'WEBHOOK_SECRET'),
  };
}
