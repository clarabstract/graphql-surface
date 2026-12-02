import type { Logger } from 'graphql-command-runner';
import { errorDetails } from './responses.ts';

/** The least time between two log lines about issuer keys that can't be fetched. */
export const ISSUER_KEYS_LOG_INTERVAL_MS = 30_000;

// Process-wide, so the surface and the host's router, which both call this
// for one service, share it.
let last = { at: -Infinity, suppressed: 0 };

/**
 * Logs a token check that threw: at error with the cause, except for
 * jwt-tenant-auth's IssuerKeysUnavailableError (told by its name), which
 * anyone can cause with a forged token naming a trusted issuer. That one is
 * logged at warn, with its message and no stack, at most once every
 * `ISSUER_KEYS_LOG_INTERVAL_MS`; the next line counts the ones left out.
 */
export function logAuthenticateFailure(logger: Logger, error: unknown, context: Record<string, unknown> = {}): void {
  if (!(error instanceof Error && error.name === 'IssuerKeysUnavailableError')) {
    logger.error('authenticate failed', { ...context, error: errorDetails(error) });
    return;
  }
  const now = Date.now();
  if (now >= last.at && now - last.at < ISSUER_KEYS_LOG_INTERVAL_MS) {
    last.suppressed++;
    return;
  }
  const suppressed = last.suppressed;
  last = { at: now, suppressed: 0 };
  logger.warn("a token's issuer keys are unavailable; answered as an internal error", { ...context, error: { name: error.name, message: error.message }, suppressed });
}
