// A token naming a trusted issuer and a key it hasn't published fails the
// token check with IssuerKeysUnavailableError, answered as a 500. Anyone can
// forge one, so each must not write an error line with a stack: it is
// logged at warn, without one, at most once per 30 seconds.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ISSUER_KEYS_LOG_INTERVAL_MS, logAuthenticateFailure } from '../../src/index.ts';
import { memoryLogger } from '../support/memory-logger.ts';

class IssuerKeysUnavailableError extends Error {
  override name = 'IssuerKeysUnavailableError';
}

const unavailable = () =>
  new IssuerKeysUnavailableError('The key a token names is not among the keys fetched from https://a.example/jwks.json less than 30 s ago', {
    cause: new Error('no applicable key found in the JSON Web Key Set'),
  });

describe('logAuthenticateFailure', () => {
  it('logs unavailable issuer keys at warn, without a stack, once per 30 seconds', (t) => {
    // Far from any earlier test's clock, so the process-wide limit starts afresh.
    t.mock.timers.enable({ apis: ['Date'], now: 1e15 });
    const logger = memoryLogger();
    for (let i = 0; i < 50; i++) logAuthenticateFailure(logger, unavailable());
    assert.equal(logger.entries.length, 1);
    assert.equal(logger.entries[0]!.level, 'warn');
    assert.match(String((logger.entries[0]!.details?.['error'] as { message: string }).message), /https:\/\/a\.example\/jwks\.json/);
    assert.doesNotMatch(JSON.stringify(logger.entries), /\bat \S+ \(|stack|no applicable key/i, 'no stack or cause');

    t.mock.timers.tick(ISSUER_KEYS_LOG_INTERVAL_MS - 1);
    logAuthenticateFailure(logger, unavailable());
    assert.equal(logger.entries.length, 1, 'still inside the 30 seconds');
    t.mock.timers.tick(1);
    logAuthenticateFailure(logger, unavailable());
    assert.equal(logger.entries.length, 2);
    assert.equal(logger.entries[1]!.details?.['suppressed'], 50, 'says how many it left out');
  });

  it('logs every other failure of the token check at error, with its stack', () => {
    const logger = memoryLogger();
    for (let i = 0; i < 3; i++) logAuthenticateFailure(logger, new Error('the token check broke'));
    assert.equal(logger.entries.length, 3);
    assert.ok(logger.entries.every((e) => e.level === 'error' && e.message === 'authenticate failed'));
    assert.match(JSON.stringify(logger.entries[0]!.details), /stack/);
  });
});
