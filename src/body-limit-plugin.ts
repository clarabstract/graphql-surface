import { GraphQLError } from 'graphql';
import type { Plugin } from 'graphql-yoga';
import { outcomeCode } from 'graphql-command-runner';
import { refusal } from './responses.ts';

// Yoga's own limiter (from @whatwg-node/server) counts a streamed body with
// `pipeThrough`. When a chunked body crosses the limit, its error cancels the
// source, which ends the Node request's async iterator, which destroys the
// request and with it the socket: the client gets no answer at all. This
// limiter just stops reading, so Yoga can answer 413, and every 413 carries
// `Connection: close` so Node doesn't read the rest of the body to reuse the
// connection.

export const TOO_LARGE_MESSAGE = 'The request body is too large.';

function tooLarge(): GraphQLError {
  return new GraphQLError(TOO_LARGE_MESSAGE, {
    extensions: { code: outcomeCode('badInput', 'graphql'), http: { status: 413, headers: { connection: 'close' } } },
  });
}

const CONTENT_LENGTH = /^\d+$/;

/**
 * Refuses a request body over `limit` bytes: up front from `Content-Length`,
 * and while streaming whether or not a length was stated. Runs after the
 * token check, so a caller without a token gets 401 whatever it sends.
 */
export function useRequestBodyLimit(limit: number): Plugin {
  return {
    onRequest({ request, setRequest, endResponse, fetchAPI }) {
      const length = request.headers.get('content-length');
      if (length !== null) {
        if (!CONTENT_LENGTH.test(length)) {
          endResponse(refusal(fetchAPI, 'badInput', 'The Content-Length header is invalid.'));
          return;
        }
        if (Number(length) > limit) {
          endResponse(refusal(fetchAPI, 'badInput', TOO_LARGE_MESSAGE, { status: 413 }));
          return;
        }
      }
      const body = request.body;
      if (!body) return;
      const reader = body.getReader();
      let read = 0;
      const limited = new fetchAPI.ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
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
    },
  };
}
