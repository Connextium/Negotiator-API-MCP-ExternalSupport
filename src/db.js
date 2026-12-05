import { readFileSync } from 'node:fs';
import pg from 'pg';

export function createPool({ databaseUrl, databaseCaFile, databaseCaPem, poolSize }) {
  const config = { connectionString: databaseUrl, connectionTimeoutMillis: 10_000, max: poolSize };
  const ca = databaseCaPem || (databaseCaFile && readFileSync(databaseCaFile, 'utf8'));
  if (ca) {
    const url = new URL(databaseUrl);
    // Connection string SSL settings otherwise override pg's explicit CA.
    url.searchParams.delete('sslmode');
    config.connectionString = url.href;
    config.ssl = { ca, rejectUnauthorized: true };
  }
  const pool = new pg.Pool(config);
  pool.on('error', (error) => console.error('Idle database connection failed', { code: error.code }));
  return pool;
}

export async function inTransaction(pool, operation) {
  const connection = await pool.connect();
  let rollbackError;
  try {
    await connection.query('BEGIN');
    const result = await operation(connection);
    await connection.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await connection.query('ROLLBACK');
    } catch (failure) {
      rollbackError = failure;
    }
    throw error;
  } finally {
    connection.release(rollbackError);
  }
}
