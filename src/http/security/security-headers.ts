import type { IncomingMessage, ServerResponse } from 'node:http';

/** Routes that answer with a page set a policy of their own over this one. */
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // Findings change, and shared caches must not keep them.
  'Cache-Control': 'no-store',
};

/** No Strict-Transport-Security: Terratrim speaks plain HTTP, so that belongs to whatever adds TLS. */
export function securityHeaders(_request: IncomingMessage, response: ServerResponse, next: () => void): void {
  for (const [name, value] of Object.entries(HEADERS)) response.setHeader(name, value);
  next();
}
