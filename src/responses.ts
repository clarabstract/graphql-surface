import { MASKED_MESSAGE, outcomeCode, type Outcome } from 'graphql-command-runner';

/** The parts of Yoga's Fetch API a refusal needs. */
export interface ResponseFetchAPI {
  Response: typeof Response;
}

/** The HTTP status a request-level error of each outcome is answered with. */
export const STATUS_BY_OUTCOME: Readonly<Record<Outcome, number>> = Object.freeze({
  notFound: 404,
  declaredError: 409,
  badInput: 400,
  unauthenticated: 401,
  notAllowed: 403,
  internal: 500,
});

/**
 * A GraphQL error body answered before Yoga reads the request: one error with
 * the outcome's GraphQL code. Every one carries `Connection: close`, so Node
 * closes the socket instead of reading the rest of the body to reuse it.
 */
export function refusal(
  fetchAPI: ResponseFetchAPI,
  outcome: Outcome,
  message: string,
  options: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const body = { errors: [{ message, extensions: { code: outcomeCode(outcome, 'graphql') } }] };
  return new fetchAPI.Response(JSON.stringify(body), {
    status: options.status ?? STATUS_BY_OUTCOME[outcome],
    headers: { 'content-type': 'application/json; charset=utf-8', ...options.headers, connection: 'close' },
  });
}

/** The masked answer to a fault of the service's own. */
export function internalRefusal(fetchAPI: ResponseFetchAPI): Response {
  return refusal(fetchAPI, 'internal', MASKED_MESSAGE);
}

/** What to log about something thrown: enough to find the cause, never sent to a caller. */
export function errorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error };
  const out: Record<string, unknown> = { name: error.name, message: error.message, stack: error.stack };
  if (error.cause !== undefined) out['cause'] = errorDetails(error.cause);
  return out;
}
