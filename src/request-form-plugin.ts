import type { Plugin } from 'graphql-yoga';
import { refusal } from './responses.ts';

// Only one request form is served: a POST with a JSON body, answered with
// JSON. Everything else is refused before the body is read, so Yoga's other
// parsers (GET query strings, form posts, `application/graphql`, multipart)
// and its streamed answers (SSE, multipart/mixed) are never reached.

const JSON_BODY = 'application/json';
const ANSWER_TYPES = new Set(['*/*', 'application/*', 'application/json', 'application/graphql-response+json']);

function mediaType(value: string): string {
  return value.split(';')[0]!.trim().toLowerCase();
}

/** The q weight of one Accept entry: 1 when it has none, 0 when it says 0 or isn't a number. */
function weight(part: string): number {
  for (const parameter of part.split(';').slice(1)) {
    const [name, value] = parameter.split('=').map((piece) => piece.trim().toLowerCase());
    if (name === 'q') {
      const q = Number(value);
      return Number.isFinite(q) && q > 0 ? q : 0;
    }
  }
  return 1;
}

/**
 * True when the request's Accept header (if any) names one of the forms we
 * answer in, or a range that covers one, at a weight above 0.
 */
function acceptsJson(accept: string | null): boolean {
  if (accept === null || accept.trim() === '') return true;
  return accept.split(',').some((part) => ANSWER_TYPES.has(mediaType(part)) && weight(part) > 0);
}

/** Refuses any method but POST, any body but JSON, and any Accept that rules out a JSON answer. */
export function useJsonPostOnly(): Plugin {
  return {
    onRequest({ request, endResponse, fetchAPI }) {
      if (request.method !== 'POST') {
        endResponse(refusal(fetchAPI, 'badInput', 'Only POST is served here.', { status: 405, headers: { allow: 'POST' } }));
        return;
      }
      const contentType = request.headers.get('content-type');
      // A list of types isn't a valid Content-Type; refuse it rather than guess.
      if (contentType === null || contentType.includes(',') || mediaType(contentType) !== JSON_BODY) {
        endResponse(refusal(fetchAPI, 'badInput', 'The request body must be application/json.', { status: 415 }));
        return;
      }
      if (!acceptsJson(request.headers.get('accept'))) {
        endResponse(refusal(fetchAPI, 'badInput', 'The answer is application/json or application/graphql-response+json.', { status: 406 }));
      }
    },
  };
}
