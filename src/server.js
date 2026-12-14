import { createApp } from './app.js';
import { serverConfig } from './config.js';
import { createDatabase } from './db.js';
import { createDocuments } from './documents.js';
import { startWebhookWorker } from './webhooks.js';

const config = serverConfig();
const database = createDatabase(config);

const app = createApp({ ...config, database, documents: createDocuments(config) });
const server = app.listen(config.port, () => {
  console.log(`Negotiation API listening on port ${config.port}`);
});

const stopWebhookWorker = startWebhookWorker({ database, webhookSecret: config.webhookSecret });

async function shutdown() {
  const closeServer = new Promise((resolve) => server.close(resolve));
  await Promise.all([closeServer, stopWebhookWorker()]);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void shutdown().catch((error) => {
      console.error('Shutdown failed', { code: error.code });
      process.exitCode = 1;
    });
  });
}
