import type { Plugin } from 'graphql-yoga';
import type { Caller } from 'graphql-command-runner';
import { callerOrRefusal, type TokenCheck } from 'jwt-tenant-auth';
import { errorDetails, graphqlCode, type Logger } from './logging.ts';
import { internalRefusal, refusal } from './responses.ts';

/** The most a token check refusal's body may hold, in bytes. */
export const MAX_REFUSAL_BODY_BYTES = 1024;

// Said in place of a token check's message that would make the body larger.
const FALLBACK_MESSAGES = {
  unauthenticated: 'A valid bearer token is required.',
  badInput: 'The request names its tenant badly, or names none.',
  notAllowed: 'The token does not allow this tenant.',
} as const;

/**
 * The token check's message, unless it would make the refusal's body larger
 * than `MAX_REFUSAL_BODY_BYTES`: jwt-tenant-auth says its wording may change,
 * and a refusal of a request without a valid token must stay within 1 KiB.
 */
function boundedMessage(outcome: keyof typeof FALLBACK_MESSAGES, message: string): string {
  const body = JSON.stringify({ errors: [{ message, extensions: { code: graphqlCode(outcome) } }] });
  return Buffer.byteLength(body) <= MAX_REFUSAL_BODY_BYTES ? message : FALLBACK_MESSAGES[outcome];
}

/** What the surface uses of jwt-tenant-auth's `TokenCheck`. */
export type SurfaceTokenCheck = Pick<TokenCheck, 'authenticate'>;

// A module-private key, so nothing a request carries can name it.
const CALLER = Symbol('graphql-surface caller');

/** The caller the token check put on this request's server context, if any. */
export function callerOf(context: unknown): Caller | undefined {
  if (context === null || typeof context !== 'object') return undefined;
  return (context as { [CALLER]?: Caller })[CALLER];
}

/**
 * The token check, in Yoga's `onRequest`, which runs before anything reads
 * the body. It puts itself first among every plugin's `onRequest` hooks (as
 * Yoga's own config plugin does), so none of Yoga's built-in request hooks,
 * such as the health check, answers a request before the token is checked.
 *
 * A refusal answers at once with `Connection: close` (the surface then
 * destroys the connection once the answer is written); a caller goes on the
 * request's own server context, which Yoga uses as the GraphQL context.
 *
 * `tenantNotNamed` is bad input here, at once: a GraphQL request names its
 * tenant only in the `Tenant-Id` header, so there is nothing further to read.
 * The surface never picks one of the token's tenants for it, even when only
 * one is left, and doesn't send the list.
 */
export function useAuthenticateFirst(tokenCheck: SurfaceTokenCheck, logger: Logger): Plugin {
  type OnRequest = NonNullable<Plugin['onRequest']>;
  const checkToken = async ({ request, serverContext, endResponse, fetchAPI }: Parameters<OnRequest>[0]) => {
    const result = await callerOrRefusal(() => tokenCheck.authenticate(request.headers), logger);
    if (result.ok) {
      const { userId, tenantId, roles, scopes } = result.caller;
      (serverContext as { [CALLER]?: Caller })[CALLER] = { userId, tenantId, roles, scopes };
    } else if (result.outcome === 'internal') endResponse(internalRefusal(fetchAPI));
    else if (result.outcome === 'tenantNotNamed') endResponse(refusal(fetchAPI, 'badInput', boundedMessage('badInput', result.message)));
    else {
      endResponse(
        refusal(fetchAPI, result.outcome, boundedMessage(result.outcome, result.message), result.outcome === 'unauthenticated' ? { headers: { 'www-authenticate': 'Bearer' } } : {}),
      );
    }
  };
  const tokenCheckPlugin: Plugin = {
    async onRequest(payload) {
      // Anything thrown here would reach whatwg-node, which answers with the stack.
      try {
        await checkToken(payload);
      } catch (error) {
        logger.error('the token check failed', { error: errorDetails(error) });
        payload.endResponse(internalRefusal(payload.fetchAPI));
      }
    },
  };
  return {
    onPluginInit({ plugins }) {
      if (!plugins.includes(tokenCheckPlugin)) plugins.unshift(tokenCheckPlugin);
    },
  };
}
