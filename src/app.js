import express from 'express';
import { createAuth } from './auth.js';
import { createBridgeRouter } from './bridge.js';
import { handleError, HttpError } from './errors.js';
import { createMcpHandler } from './mcp.js';
import { createRequisitionRouter } from './requisitions.js';

export function createApp({ pool, documents, publicBaseUrl, oauthTokenSecret, bridgeToken }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const { tokenRouter, authenticate } = createAuth({ pool, oauthTokenSecret });
  const json = express.json({ limit: '256kb' });
  app.use('/oauth2', tokenRouter);
  app.use('/v1', authenticate, json, createRequisitionRouter({ pool, documents, publicBaseUrl }));
  app.use('/internal', createBridgeRouter({ pool, documents, bridgeToken }));
  app.all('/mcp', authenticate, json, createMcpHandler({ publicBaseUrl }));
  app.use((req, res, next) => next(new HttpError(404, 'not_found', 'Route not found.')));
  app.use(handleError);
  return app;
}
