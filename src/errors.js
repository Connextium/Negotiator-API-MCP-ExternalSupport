export class HttpError extends Error {
  constructor(status, error, message, headers) {
    super(message);
    this.status = status;
    this.error = error;
    this.headers = headers;
  }
}

export function handleError(error, req, res, next) {
  if (res.headersSent) return next(error);
  if (error instanceof HttpError) {
    if (error.headers) res.set(error.headers);
    return res.status(error.status).json({ error: error.error, message: error.message });
  }
  if (error.type === 'entity.too.large') {
    return res.status(413).json({ error: 'payload_too_large', message: 'Request body is too large.' });
  }
  if (error.type === 'entity.parse.failed' || error instanceof URIError) {
    return res.status(400).json({ error: 'bad_request', message: 'Malformed request.' });
  }
  if (error.status === 415 && ['charset.unsupported', 'encoding.unsupported'].includes(error.type)) {
    return res.status(415).json({ error: 'unsupported_media_type', message: 'Unsupported request encoding.' });
  }
  console.error('Request failed', { method: req.method, route: req.route?.path, code: error.code });
  return res.status(500).json({ error: 'internal_error', message: 'The request could not be completed.' });
}
