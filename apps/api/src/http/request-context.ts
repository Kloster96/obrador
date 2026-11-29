import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { Logger } from 'pino';

declare module 'express-serve-static-core' {
  interface Request {
    /** Unique id of this request, also returned in the X-Request-Id header and in error bodies. */
    id: string;
    /** pino child logger already tagged with the request id. */
    log: Logger;
    /** Data parsed by the validate() middleware. Use this, never the raw req.body. */
    validated: { body?: unknown; params?: unknown; query?: unknown };
  }
}

// Only short, boring ids are accepted from the client; anything else could forge log lines.
const SAFE_REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;

/** Assigns the request id, creates the child logger and logs one line when the response ends. */
export function requestContext(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const incoming = req.header('x-request-id');
    req.id = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
    req.log = logger.child({ requestId: req.id });
    req.validated = {};
    res.setHeader('X-Request-Id', req.id);

    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      req.log.info(
        {
          method: req.method,
          // Path only: the query string may carry tokens.
          path: req.path,
          status: res.statusCode,
          durationMs: Number((process.hrtime.bigint() - startedAt) / 1_000_000n),
        },
        'request completed',
      );
    });
    next();
  };
}
