import { Request, Response, NextFunction } from 'express';

// Basic in-memory sliding-window limiter for the unauthenticated QR-ordering
// surface (closes the "no rate limiting" gap from the audit).
//
// CAVEAT: Netlify Functions containers are not guaranteed to stay warm or
// be shared across concurrent invocations, so this is a best-effort layer,
// not a hard guarantee — for real abuse resistance in production, put this
// behind Netlify Rate Limiting (netlify.toml [[edge_functions]] / rate
// limiting rules) or a shared store like Upstash Redis. Documented here
// rather than silently relied upon.
const hits = new Map<string, { count: number; resetAt: number }>();

export function rateLimit(maxRequests: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${req.ip}:${req.baseUrl}`;
    const now = Date.now();
    const entry = hits.get(key);

    if (!entry || entry.resetAt < now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (entry.count >= maxRequests) {
      return res.status(429).json({ error: 'Too many requests, please slow down' });
    }
    entry.count += 1;
    next();
  };
}
