import { NextFunction, Request, RequestHandler, Response } from 'express';

import { PUBLIC_ORIGIN } from '../util/publicOrigin';

// Redirect requests that reach the server under any host other than the public
// origin's (a stray www., a raw load-balancer/instance IP, or a third-party
// domain whose DNS/CDN happens to point at us) to the same path on the
// canonical origin. The app otherwise answers every Host, so another domain
// could serve RobocodeJs pages as if they were its own, and a user who signs in
// there gets a cookie scoped to the wrong site.
//
// `/health` is exempt: the load balancer's health checker addresses each
// instance by its private IP, so redirecting it would fail every check and
// take the environment out of service.
//
// GET/HEAD get a 301 (cacheable, what browsers and crawlers expect); every
// other method gets a 308 so a POST (e.g. an MCP client on the wrong host)
// is replayed with its method and body intact rather than downgraded to GET.

export const CANONICAL_EXEMPT_PATHS: ReadonlySet<string> = new Set(['/health']);

// Host header → bare lowercase hostname (port dropped, IPv6 brackets kept).
const hostnameOf = (host: string): string => {
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
};

export const canonicalHost = (
  origin: string = PUBLIC_ORIGIN
): RequestHandler => {
  const canonical = new URL(origin);
  const canonicalHostname = canonical.hostname.toLowerCase();
  const base = origin.replace(/\/+$/, '');

  return (req: Request, res: Response, next: NextFunction) => {
    if (CANONICAL_EXEMPT_PATHS.has(req.path)) return next();
    const host = req.headers.host;
    if (!host || hostnameOf(host) === canonicalHostname) return next();
    const status = req.method === 'GET' || req.method === 'HEAD' ? 301 : 308;
    res.redirect(status, base + req.originalUrl);
  };
};

// On in production only (dev runs on localhost/Codespaces hosts, tests on
// supertest's 127.0.0.1). CANONICAL_HOST_REDIRECT=false is the escape hatch if
// a legitimate alternate host ever needs to be served.
export const canonicalHostEnabled = (env = process.env): boolean =>
  env.NODE_ENV === 'production' && env.CANONICAL_HOST_REDIRECT !== 'false';
