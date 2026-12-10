import { AUTH_MESSAGES } from '@docchat/shared';
import type { RequestHandler } from 'express';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * CSRF protection for a same-origin cookie setup (OWASP: Fetch Metadata and
 * Origin checks). The browser only talks to the web origin, which forwards
 * /api/* here with the browser's own Origin and Sec-Fetch-Site headers.
 *
 * For state-changing methods:
 * - If Sec-Fetch-Site is present (all current browsers send it, and pages
 *   can't forge it), it must be "same-origin".
 * - Otherwise Origin must equal WEB_ORIGIN.
 * - A request with neither is rejected.
 *
 * SameSite=Lax on the cookie and JSON-only bodies are a second layer.
 */
export function sameOriginOnly(webOrigin: string): RequestHandler {
  return (req, res, next) => {
    if (!UNSAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    const fetchSite = req.get('sec-fetch-site');
    const allowed =
      fetchSite !== undefined ? fetchSite === 'same-origin' : req.get('origin') === webOrigin;
    if (!allowed) {
      res.status(403).json({ error: AUTH_MESSAGES.crossOrigin });
      return;
    }
    next();
  };
}
