import type { Request, Response } from 'express';

/**
 * A weak ETag built from whatever makes the answer different. Weak, because these are
 * not byte-for-byte guarantees: two answers with the same version and status are the
 * same answer as far as a poller is concerned, whatever the server time says.
 */
export function weakEtag(...parts: (string | number | boolean | null | undefined)[]): string {
  return `W/"${parts.map((part) => String(part ?? '')).join('-')}"`;
}

/** True when the client already has this exact version. */
export function matchesIfNoneMatch(request: Request, etag: string): boolean {
  const header = request.headers['if-none-match'];
  if (!header) return false;

  const sent = Array.isArray(header) ? header : [header];
  return sent
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .some((value) => value === etag || value === '*' || stripWeak(value) === stripWeak(etag));
}

/**
 * Answer a poll: the ETag goes on every reply, and a client that already has this
 * version gets `304 Not Modified` with no body at all.
 *
 * Polling is how this platform does live updates — there are no WebSockets on shared
 * hosting — so the cheap repeat answer matters more than it usually would.
 */
export function sendWithEtag(
  request: Request,
  response: Response,
  etag: string,
  payload: unknown,
  cacheControl: string,
): void {
  response.setHeader('ETag', etag);
  response.setHeader('Cache-Control', cacheControl);

  if (matchesIfNoneMatch(request, etag)) {
    response.status(304).end();
    return;
  }

  response.status(200).json(payload);
}

function stripWeak(value: string): string {
  return value.startsWith('W/') ? value.slice(2) : value;
}
