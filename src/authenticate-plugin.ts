import type { Plugin } from 'graphql-yoga';
import type { Caller, Logger } from 'graphql-command-runner';
import type { TokenCheck } from 'jwt-tenant-auth';
import type { IncomingMessage } from 'node:http';
import { lingerOnClose } from './linger.ts';
import { errorDetails, internalRefusal, refusal } from './responses.ts';

export type Authenticate = TokenCheck['authenticate'];

// A module-private key, so nothing a request carries can name it.
const CALLER = Symbol('graphql-surface caller');

/** The caller the token check put on this request's server context, if any. */
export function callerOf(context: unknown): Caller | undefined {
  if (context === null || typeof context !== 'object') return undefined;
  return (context as { [CALLER]?: Caller })[CALLER];
}

const REFUSED_OUTCOMES = new Set(['unauthenticated', 'badInput', 'notAllowed']);

/**
 * The token check, in Yoga's `onRequest`, which runs before anything reads
 * the body. It puts itself first among every plugin's `onRequest` hooks (as
 * Yoga's own config plugin does), so none of Yoga's built-in request hooks,
 * such as the health check, answers a request before the token is checked.
 *
 * A refusal answers at once with `Connection: close`; a caller goes on the
 * request's own server context, which Yoga uses as the GraphQL context.
 */
export function useAuthenticateFirst(authenticate: Authenticate, logger: Logger): Plugin {
  type OnRequest = NonNullable<Plugin['onRequest']>;
  const checkToken = async ({ request, serverContext, endResponse, fetchAPI }: Parameters<OnRequest>[0]) => {
    let result: Awaited<ReturnType<Authenticate>>;
    try {
      result = await authenticate(request.headers);
    } catch (error) {
      logger.error('authenticate failed', { error: errorDetails(error) });
      endResponse(internalRefusal(fetchAPI));
      return;
    }
    if (result?.ok === true && result.caller !== null && typeof result.caller === 'object') {
      (serverContext as { [CALLER]?: Caller })[CALLER] = result.caller;
      // A token holder's later refusals (413 and the like) should reach it even mid-body.
      lingerOnClose((serverContext as { req?: IncomingMessage }).req);
      return;
    }
    if (result?.ok === false && REFUSED_OUTCOMES.has(result.outcome) && typeof result.message === 'string') {
      endResponse(
        refusal(fetchAPI, result.outcome, result.message, result.outcome === 'unauthenticated' ? { headers: { 'www-authenticate': 'Bearer' } } : {}),
      );
      return;
    }
    // Fail closed on anything authenticate shouldn't return.
    logger.error('authenticate returned something that is neither a caller nor a refusal', {
      ok: (result as { ok?: unknown } | undefined)?.ok,
      outcome: (result as { outcome?: unknown } | undefined)?.outcome,
    });
    endResponse(internalRefusal(fetchAPI));
  };
  const tokenCheck: Plugin = {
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
      if (!plugins.includes(tokenCheck)) plugins.unshift(tokenCheck);
    },
  };
}
