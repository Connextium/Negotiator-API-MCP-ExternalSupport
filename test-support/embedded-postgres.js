import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';

// A serialized single-connection PostgreSQL pool for the API integration suite.
export async function embeddedPool() {
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);`);
  for (const file of [
    '20261204000100_negotiation.sql',
    '20261205000100_negotiation_failures.sql',
  ]) {
    await db.exec(
      await readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), 'utf8')
    );
  }
  let tail = Promise.resolve();
  async function acquire() {
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const previous = tail;
    tail = previous.then(() => pending);
    await previous;
    return release;
  }
  const query = async (sql, values) => {
    const result = await db.query(sql, values);
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  };
  return {
    async query(sql, values) {
      const release = await acquire();
      try {
        return await query(sql, values);
      } finally {
        release();
      }
    },
    async connect() {
      const release = await acquire();
      return { query, release };
    },
    async end() {
      await tail;
      await db.close();
    },
  };
}
