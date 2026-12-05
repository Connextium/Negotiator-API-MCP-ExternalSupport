import { createApp } from './app.js';
import { serverConfig } from './config.js';
import { createPool } from './db.js';
import { createDocuments } from './documents.js';
import { startWebhookWorker } from './webhooks.js';

const config = serverConfig();
const pool = createPool(config);

try {
  await pool.query('SELECT 1 FROM public.requisitions LIMIT 1');
} catch (error) {
  await pool.end();
  console.error('Cannot connect to the migrated database', { code: error.code });
  process.exit(1);
}

const app = createApp({ ...config, pool, documents: createDocuments(config) });
const server = app.listen(config.port, () => {
  console.log(`Negotiation API listening on port ${config.port}`);
});

const stopWebhookWorker = startWebhookWorker({ pool, webhookSecret: config.webhookSecret });

async function shutdown() {
  const closeServer = new Promise((resolve) => server.close(resolve));
  await Promise.all([closeServer, stopWebhookWorker()]);
  await pool.end();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void shutdown().catch((error) => {
      console.error('Shutdown failed', { code: error.code });
      process.exitCode = 1;
    });
  });
}
