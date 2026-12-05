import { attachDatabasePool, waitUntil } from '@vercel/functions';
import express from 'express';
import { createApp } from './src/app.js';
import { serverConfig } from './src/config.js';
import { createPool } from './src/db.js';
import { createDocuments } from './src/documents.js';
import { drainWebhookOutbox } from './src/webhooks.js';

const config = serverConfig();
const pool = createPool({ ...config, poolSize: 2 });
attachDatabasePool(pool);

const drainWebhooks = () => drainWebhookOutbox({ pool, webhookSecret: config.webhookSecret });

function scheduleWebhooks() {
  waitUntil(drainWebhooks().catch((error) => {
    console.error('Could not process the webhook outbox', { code: error.code });
  }));
}

const app = createApp({
  ...config,
  app: express(),
  pool,
  documents: createDocuments(config),
  scheduleWebhooks,
  drainWebhooks,
  cronSecret: process.env.CRON_SECRET,
});

export default app;
