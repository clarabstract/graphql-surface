import { GraphQLError } from 'graphql';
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

interface SurfaceHttp {
  status: number;
  headers?: Record<string, string>;
}

const surfaceErrors = new WeakMap<object, SurfaceHttp>();

/**
 * A GraphQL error raised by this surface itself, whose HTTP status and
 * headers are kept when it is answered. Status and headers on any other error
 * are dropped.
 */
export function surfaceError(outcome: Outcome, message: string, http: SurfaceHttp): GraphQLError {
  const error = new GraphQLError(message, { extensions: { code: outcomeCode(outcome, 'graphql') } });
  surfaceErrors.set(error, http);
  return error;
}

/** The status and headers this surface gave an error it raised, if it raised it. */
export function httpOfSurfaceError(error: unknown): SurfaceHttp | undefined {
  return error !== null && typeof error === 'object' ? surfaceErrors.get(error) : undefined;
}
