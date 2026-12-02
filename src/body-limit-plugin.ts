import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'graphql-yoga';
import type { Logger } from 'graphql-command-runner';
import { callerOf } from './authenticate-plugin.ts';
import { errorDetails, internalRefusal, refusal, surfaceError } from './responses.ts';

// Node's own test for a request that waits for `100 Continue` (HTTP/1.1 only).
const EXPECTS_CONTINUE = /(?:^|\W)100-continue(?:$|\W)/i;

/**
 * Sends `100 Continue` to a request that asked for it, unless something was
 * already sent. The host's server listens for `checkContinue`, so Node sends
 * none by itself; a refused request never gets here.
 */
function continueIfAsked({ req, res }: { req?: IncomingMessage; res?: ServerResponse }): void {
  if (!req || !res || req.httpVersion !== '1.1' || !EXPECTS_CONTINUE.test(req.headers.expect ?? '')) return;
  // `_sent100` is set by Node's own writeContinue, including the one it sends when nothing listens for checkContinue.
  if ((res as { _sent100?: boolean })._sent100 || res.headersSent || res.writableEnded) return;
  res.writeContinue();
}

// Yoga's own limiter (from @whatwg-node/server) counts a streamed body with
// `pipeThrough`. When a chunked body crosses the limit, its error cancels the
// source, which ends the Node request's async iterator, which destroys the
// request and with it the socket: the client gets no answer at all. This
// limiter just stops reading, so Yoga can answer 413, and every 413 carries
// `Connection: close`, so the surface ends the connection with the bounded
// discard (src/connection.ts) rather than read the rest of the body.

export const TOO_LARGE_MESSAGE = 'The request body is too large.';

function tooLarge() {
  return surfaceError('badInput', TOO_LARGE_MESSAGE, { status: 413, headers: { connection: 'close' } });
}

/**
 * Refuses a request body over `limit` bytes: up front from `Content-Length`,
 * and while streaming whether or not a length was stated. Runs after the
 * token check, so a caller without a token gets 401 whatever it sends.
 * Node's HTTP parser already refuses a Content-Length that isn't digits; if
 * one ever got here, `Number` gives NaN, which isn't over the limit, and the
 * streamed count below still holds.
 */
export function useRequestBodyLimit(limit: number, logger: Logger): Plugin {
  return {
    onRequest(payload) {
      // Anything thrown here would reach whatwg-node, which answers with the stack.
      try {
        limitBody(payload);
      } catch (error) {
        logger.error('the body limit failed', { error: errorDetails(error) });
        payload.endResponse(internalRefusal(payload.fetchAPI));
      }
    },
  };

  function limitBody({ request, setRequest, endResponse, fetchAPI, serverContext }: Parameters<NonNullable<Plugin['onRequest']>>[0]): void {
    const length = request.headers.get('content-length');
    if (length !== null && Number(length) > limit) {
      endResponse(refusal(fetchAPI, 'badInput', TOO_LARGE_MESSAGE, { status: 413 }));
      return;
    }
    // Every check the headers allow has passed, the token check first: a
    // caller that asked before sending its body may send it now.
    if (callerOf(serverContext)) continueIfAsked(serverContext as { req?: IncomingMessage; res?: ServerResponse });
    const body = request.body;
    if (!body) return;
    const reader = body.getReader();
    let read = 0;
    const limited = new fetchAPI.ReadableStream<Uint8Array>({
      async pull(controller) {
        // The Fetch ponyfill attaches no handler to pull's promise, so a
        // rejection here (the client went away mid-body) would be unhandled
        // and end the process. Hand it to the stream's reader instead.
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await reader.read();
        } catch (error) {
          controller.error(error);
          return;
        }
        const { done, value } = next;
        if (done) {
          controller.close();
          return;
        }
        read += value.byteLength;
        if (read > limit) {
          // Stop reading, and leave the source alone: cancelling it, or even
          // releasing the reader (which the Fetch ponyfill turns into the Node
          // iterator's return()), destroys the request and the socket with it.
          // The 413 closes the connection instead.
          controller.error(tooLarge());
          return;
        }
        controller.enqueue(value);
      },
      // No cancel hook: forwarding a cancel to the source would destroy the
      // request (see above). An unread rest of the body is left to Node.
    });
    setRequest(
      new fetchAPI.Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: limited,
        signal: request.signal,
        // @ts-expect-error duplex is required for a streamed body
        duplex: 'half',
      }),
    );
  }
}
