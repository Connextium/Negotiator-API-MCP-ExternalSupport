import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { createOrganizationRegistration } from './organization-registration.js';
import { createAuth } from './auth.js';
import { createBridgeAuth } from './bridge-auth.js';
import { createBridgeMcpHandler } from './bridge-mcp.js';
import { createBridgeRouter } from './bridge.js';
import { handleError, HttpError } from './errors.js';
import { createMcpHandler } from './mcp.js';
import { createRequisitionOperations, createRequisitionRouter } from './requisitions.js';

export function createApp({
  database, documents, publicBaseUrl, oauthTokenSecret, bridgeToken,
  scheduleWebhooks, drainWebhooks, cronSecret, organizationRegistrationToken,
  app = express(),
}) {
  app.disable('x-powered-by');
  app.set('etag', false);
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const { tokenRouter, authenticate } = createAuth({ database, oauthTokenSecret });
  const bridgeAuth = createBridgeAuth({ publicBaseUrl, bridgeToken, oauthTokenSecret });
  const operations = createRequisitionOperations({ database, publicBaseUrl });
  const json = express.json({ limit: '256kb' });
  app.use('/oauth2', tokenRouter);
  app.post('/v1/organizations/register', createOrganizationRegistration({ database, organizationRegistrationToken, oauthTokenSecret }));
  app.use(bridgeAuth.router);
  app.get('/v1/integration/identity', authenticate, (req, res) => {
    res.json({ org_id: req.party.org_id, scope: req.party.scope, client_id: req.integrationClientId });
  });
  app.use('/v1', authenticate, json, createRequisitionRouter({ database, documents, operations }));
  if (cronSecret && drainWebhooks) {
    const expected = Buffer.from(`Bearer ${cronSecret}`);
    app.head('/internal/webhook-outbox', (req, res) => res.set('Allow', 'GET').sendStatus(405));
    app.get('/internal/webhook-outbox', async (req, res) => {
      const authorization = Buffer.from(req.get('Authorization') ?? '');
      if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
        res.set('WWW-Authenticate', 'Bearer');
        throw new HttpError(401, 'unauthorized', 'Valid cron credentials are required.');
      }
      res.json({ attempted: await drainWebhooks() });
    });
  }
  app.all('/internal/mcp', bridgeAuth.authenticate, express.json({ limit: '26mb' }),
    createBridgeMcpHandler({ database, documents, publicBaseUrl, scheduleWebhooks }));
  app.use('/internal', createBridgeRouter({ database, documents, bridgeToken, scheduleWebhooks }));
  app.all('/mcp', authenticate, json, createMcpHandler({ publicBaseUrl, operations }));
  app.use((req, res, next) => next(new HttpError(404, 'not_found', 'Route not found.')));
  app.use(handleError);
  return app;
}
