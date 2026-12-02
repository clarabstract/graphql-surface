// A token naming a trusted issuer and a key it hasn't published fails the
// token check with IssuerKeysUnavailableError, answered as a 500. Anyone can
// forge one, so each must not write an error line with a stack: it is
// logged at warn, without one, at most once per issuer per 30 seconds.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ISSUER_KEYS_LOG_INTERVAL_MS, logAuthenticateFailure } from '../../src/index.ts';
import { memoryLogger } from '../support/memory-logger.ts';

class IssuerKeysUnavailableError extends Error {
  override name = 'IssuerKeysUnavailableError';
}

const unavailable = (keysUrl: string) =>
  new IssuerKeysUnavailableError(`The key a token names is not among the keys fetched from ${keysUrl} less than 30 s ago, and it is too soon to fetch them again; the key may be new`, {
    cause: new Error('no applicable key found in the JSON Web Key Set'),
  });

/** A token-shaped string naming `iss`; its signature is never looked at. */
const forged = (iss: string) => `Bearer ${Buffer.from('{"alg":"RS256","kid":"made-up"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss, sub: 'x' })).toString('base64url')}.c2ln`;

describe('logAuthenticateFailure', () => {
  it('logs unavailable issuer keys at warn, without a stack, once per issuer per 30 seconds', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const logger = memoryLogger();
    const a = `https://a-${Math.random()}.example/`;
    const b = `https://b-${Math.random()}.example/`;
    for (let i = 0; i < 50; i++) logAuthenticateFailure(logger, unavailable(`${a}jwks.json`), forged(a));
    logAuthenticateFailure(logger, unavailable(`${b}jwks.json`), forged(b));
    assert.equal(logger.entries.length, 2);
    assert.ok(logger.entries.every((e) => e.level === 'warn'));
    assert.deepEqual(
      logger.entries.map((e) => e.details?.['issuer']),
      [a, b],
    );
    const text = JSON.stringify(logger.entries);
    assert.doesNotMatch(text, /\bat \S+ \(|stack/i, 'no stack');
    assert.doesNotMatch(text, /made-up|c2ln|eyJ/, 'no part of the token');

    t.mock.timers.tick(ISSUER_KEYS_LOG_INTERVAL_MS - 1);
    logAuthenticateFailure(logger, unavailable(`${a}jwks.json`), forged(a));
    assert.equal(logger.entries.length, 2, 'still inside the 30 seconds');
    t.mock.timers.tick(1);
    logAuthenticateFailure(logger, unavailable(`${a}jwks.json`), forged(a));
    assert.equal(logger.entries.length, 3);
    assert.equal(logger.entries[2]!.details?.['suppressed'], 50, 'says how many it left out');
  });

  it('logs every other failure of the token check at error, with its stack', () => {
    const logger = memoryLogger();
    for (let i = 0; i < 3; i++) logAuthenticateFailure(logger, new Error('the token check broke'), forged('https://a.example/'));
    assert.equal(logger.entries.length, 3);
    assert.ok(logger.entries.every((e) => e.level === 'error' && e.message === 'authenticate failed'));
    assert.match(JSON.stringify(logger.entries[0]!.details), /stack/);
  });

  it('copes with a header that is not a token at all', () => {
    const logger = memoryLogger();
    for (const header of [null, '', 'Bearer', 'Bearer a.b', 'Bearer a.%%%.c', `Bearer x.${Buffer.from('[1]').toString('base64url')}.y`, 'Basic dXNlcg==']) {
      logAuthenticateFailure(logger, unavailable('https://odd.example/jwks.json'), header);
    }
    assert.ok(logger.entries.length >= 1 && logger.entries.every((e) => e.level === 'warn'));
  });
});
