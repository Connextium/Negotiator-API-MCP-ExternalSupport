import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';

export async function embeddedSupabase(supabaseServiceKey = 'sb_secret_fixture') {
  const supabaseUrl = 'https://supabase.example.test';
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);`);
  for (const file of [
    '20261204000100_negotiation.sql',
    '20261205000100_negotiation_failures.sql',
    '20261213000100_negotiator_data_api.sql',
    '20261214000200_organization_registration.sql',
    '20261214000500_negotiator_flow_runs.sql',
    '20261215000100_organization_registration_environments.sql',
    '20261215000200_close_negotiation.sql',
    '20261215000300_prevent_flow_run_reuse.sql',
  ]) {
    await db.exec(
      await readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), 'utf8')
    );
  }
  return {
    config: { supabaseUrl, supabaseServiceKey },
    query: db.query.bind(db),
    close: db.close.bind(db),
    async request(url, options) {
      assert.equal(url.origin, supabaseUrl);
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.apikey, supabaseServiceKey);
      const authorization = supabaseServiceKey.startsWith('sb_secret_') ? undefined : `Bearer ${supabaseServiceKey}`;
      assert.equal(options.headers.authorization, authorization);
      const [, operation] = /^\/rest\/v1\/rpc\/(negotiator_[a-z_]+)$/.exec(url.pathname) ?? [];
      assert.ok(operation);
      const args = Object.entries(JSON.parse(options.body));
      const bindings = args.map(([key], index) => {
        assert.match(key, /^p_[a-z_]+$/);
        return `${key} => $${index + 1}`;
      });

      // Execute each RPC in its own service-role transaction, as PostgREST does.
      try {
        const result = await db.transaction(async (tx) => {
          await tx.exec('set local role service_role');
          const { rows: [row] } = await tx.query(
            `select public.${operation}(${bindings.join(', ')}) as result`,
            args.map(([, value]) => value),
          );
          return row.result;
        });
        if (operation === 'negotiator_create_oauth_client' || operation === 'negotiator_record_webhook') {
          return new Response(null, { status: 204 });
        }
        return Response.json(result);
      } catch (error) {
        const status = /^PT[45][0-9]{2}$/.test(error.code) ? Number(error.code.slice(2)) : 400;
        return Response.json({ code: error.code, message: error.message, details: error.detail }, { status });
      }
    },
  };
}
