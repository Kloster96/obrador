import cors from 'cors';
import type { RequestHandler } from 'express';
import helmet from 'helmet';

/** helmet with a strict CSP: this API serves JSON only, so nothing may load or frame anything. */
export function securityHeaders(): RequestHandler[] {
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
  return [
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { 'default-src': ["'none'"], 'frame-ancestors': ["'none'"] },
      },
      referrerPolicy: { policy: 'no-referrer' },
    }),
    noStore,
  ];
}

/** CORS limited to the web app origin, with credentials (the refresh cookie). */
export function corsPolicy(webOrigin: string): RequestHandler {
  return cors({
    origin: (origin, callback) => callback(null, origin === webOrigin ? webOrigin : false),
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id'],
    maxAge: 600,
  });
}
