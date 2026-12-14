export function supabaseHeaders(key) {
  const headers = { apikey: key };
  if (!key.startsWith('sb_secret_')) {
    headers.authorization = `Bearer ${key}`;
  }
  return headers;
}
