import type { Plugin } from 'graphql-yoga';
import { answerMediaType, utf8MediaType } from 'node-http-refusal';
import { refusal } from './responses.ts';

// Only one request form is served: a POST with a JSON body, answered with
// JSON. Everything else is refused before the body is read, so Yoga's other
// parsers (GET query strings, form posts, `application/graphql`, multipart)
// and its streamed answers (SSE, multipart/mixed) are never reached. The
// Content-Type and Accept rules are node-http-refusal's, as on every surface.

/** The forms an answer can take, the one Yoga picks by default first. */
const ANSWER_TYPES = ['application/json', 'application/graphql-response+json'];

/**
 * Refuses any method but POST, any body but JSON in UTF-8, any compressed
 * body (a `Content-Encoding` other than `identity`, or a `Transfer-Encoding`
 * other than `chunked`), and any Accept that
 * rules out both answer forms. Yoga picks the answer's form from the Accept
 * header without weighing q, so the header is replaced with the one form it
 * lets through first.
 */
export function useJsonPostOnly(): Plugin {
  return {
    onRequest({ request, endResponse, fetchAPI }) {
      if (request.method !== 'POST') {
        endResponse(refusal(fetchAPI, 'badInput', 'Only POST is served here.', { status: 405, headers: { allow: 'POST' } }));
        return;
      }
      if (utf8MediaType(request.headers.get('content-type') ?? undefined) !== 'application/json') {
        endResponse(refusal(fetchAPI, 'badInput', 'The request body must be application/json, in UTF-8.', { status: 415 }));
        return;
      }
      // Nothing here decompresses a body, so a compressed one is refused
      // rather than read: the body limit then always counts what is parsed.
      const encoding = request.headers.get('content-encoding');
      if (encoding !== null && encoding.trim().toLowerCase() !== 'identity') {
        endResponse(refusal(fetchAPI, 'badInput', 'The request body must not be compressed.', { status: 415 }));
        return;
      }
      // Node hands over a body sent with `Transfer-Encoding: gzip, chunked`
      // still compressed, so any transfer coding but chunked is refused too.
      const transfer = request.headers.get('transfer-encoding');
      if (transfer !== null && transfer.trim().toLowerCase() !== 'chunked') {
        endResponse(refusal(fetchAPI, 'badInput', 'The request body must not be compressed.', { status: 415 }));
        return;
      }
      const answerType = answerMediaType(request.headers.get('accept') ?? undefined, ANSWER_TYPES);
      if (answerType === null) {
        endResponse(refusal(fetchAPI, 'badInput', 'The answer is application/json or application/graphql-response+json.', { status: 406 }));
        return;
      }
      request.headers.set('accept', answerType);
    },
  };
}
