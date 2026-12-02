import type { Logger } from 'graphql-command-runner';
import { errorDetails } from './responses.ts';

/** The least time between two log lines about one issuer's unavailable keys. */
export const ISSUER_KEYS_LOG_INTERVAL_MS = 30_000;
/** Issuers tracked at once; more is only possible if the header can't be read the way the token check reads it. */
const MAX_TRACKED_ISSUERS = 100;
const ISSUER_LOG_LENGTH = 200;

interface LastLine {
  at: number;
  suppressed: number;
}

// Process-wide, so the surface and the host's router, which both call this
// for one service, share it.
const lastLines = new Map<string, LastLine>();

/**
 * jwt-tenant-auth's IssuerKeysUnavailableError, told by its name: it is the
 * token check's own, and a copy of the package elsewhere has its own class.
 */
function isIssuerKeysUnavailable(error: unknown): error is Error {
  return error instanceof Error && error.name === 'IssuerKeysUnavailableError';
}

/**
 * The issuer a bearer token names, read without checking anything, for the
 * log only. The token check fails this way only for a token whose issuer is
 * on its trusted list, so this is one of those, or, for a header it can't
 * read, `'(unreadable)'`.
 */
function issuerNamedBy(authorization: string | null | undefined): string {
  const token = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(authorization ?? '')?.[1];
  const payload = token?.split('.')[1];
  if (payload) {
    try {
      const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      const iss = claims !== null && typeof claims === 'object' ? (claims as { iss?: unknown }).iss : undefined;
      if (typeof iss === 'string') return iss.slice(0, ISSUER_LOG_LENGTH);
    } catch {
      // Not JSON: unreadable.
    }
  }
  return '(unreadable)';
}

/**
 * Logs a token check that threw. Most failures are logged at error with the
 * cause. A token naming a trusted issuer and a key that can't be fetched
 * (jwt-tenant-auth's IssuerKeysUnavailableError) is different: anyone can
 * forge one, and each is answered as an internal error, so it is logged at
 * warn, without a stack or cause, and at most once per issuer every
 * `ISSUER_KEYS_LOG_INTERVAL_MS`; the next line says how many were left out.
 * The answer to the caller doesn't change. No part of the token is logged.
 */
export function logAuthenticateFailure(logger: Logger, error: unknown, authorization: string | null | undefined, context: Record<string, unknown> = {}): void {
  if (!isIssuerKeysUnavailable(error)) {
    logger.error('authenticate failed', { ...context, error: errorDetails(error) });
    return;
  }
  const issuer = issuerNamedBy(authorization);
  const now = Date.now();
  const last = lastLines.get(issuer);
  if (last && now >= last.at && now - last.at < ISSUER_KEYS_LOG_INTERVAL_MS) {
    last.suppressed++;
    return;
  }
  if (!last && lastLines.size >= MAX_TRACKED_ISSUERS) {
    for (const [key, line] of lastLines) if (!(now >= line.at && now - line.at < ISSUER_KEYS_LOG_INTERVAL_MS)) lastLines.delete(key);
    if (lastLines.size >= MAX_TRACKED_ISSUERS) return;
  }
  lastLines.set(issuer, { at: now, suppressed: 0 });
  logger.warn("a token's issuer keys are unavailable; answered as an internal error", {
    ...context,
    issuer,
    error: { name: error.name, message: error.message },
    suppressed: last?.suppressed ?? 0,
  });
}
