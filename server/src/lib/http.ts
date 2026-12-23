import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { ZodError } from 'zod';

export class HttpError extends Error {
  constructor(public status: number, message: string, public code = 'error') {
    super(message);
  }
}

/** Wraps an async route so thrown errors reach the error handler. */
export const ah =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ZodError) {
    return res.status(400).json({ error: 'validation_failed', message: 'Invalid request', issues: err.issues });
  }
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.code, message: err.message });
  }
  // Client errors raised by Express's own middleware (malformed or oversized JSON, a missing static
  // file) carry a 4xx status and expose=true. They are the client's fault, not a server failure.
  const e = err as { status?: unknown; expose?: unknown; type?: unknown };
  if (typeof e?.status === 'number' && e.status >= 400 && e.status < 500 && e.expose === true) {
    const code = e.status === 404 ? 'not_found' : e.status === 413 ? 'payload_too_large' : typeof e.type === 'string' ? e.type : 'bad_request';
    return res.status(e.status).json({ error: code, message: e.status === 404 ? 'Not found' : 'Invalid request body' });
  }
  console.error(err);
  res.status(500).json({ error: 'internal', message: 'Internal server error' });
}

export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
