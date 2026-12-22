import { GraphQLError } from 'graphql';
import { OUTCOME_CODES } from 'graphql-command-runner';
import { MASKED_MESSAGE, graphqlCode, type CodedOutcome } from './logging.ts';

/** The parts of Yoga's Fetch API a refusal needs. */
export interface ResponseFetchAPI {
  Response: typeof Response;
}

/**
 * The HTTP status a request-level error of each outcome is answered with:
 * the runner table's `rest` status, so a refusal has the same status here as
 * on REST.
 */
export const STATUS_BY_OUTCOME: Readonly<Record<CodedOutcome, number>> = Object.freeze({
  badInput: OUTCOME_CODES.badInput.rest,
  unauthenticated: OUTCOME_CODES.unauthenticated.rest,
  missingScope: OUTCOME_CODES.missingScope.rest,
  notAllowed: OUTCOME_CODES.notAllowed.rest,
  internal: OUTCOME_CODES.internal.rest,
});

/**
 * A GraphQL error body answered before Yoga reads the request: one error with
 * the outcome's GraphQL code. Every one carries `Connection: close`, so Node
 * closes the socket instead of reading the rest of the body to reuse it.
 */
export function refusal(
  fetchAPI: ResponseFetchAPI,
  outcome: CodedOutcome,
  message: string,
  options: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const body = { errors: [{ message, extensions: { code: graphqlCode(outcome) } }] };
  return new fetchAPI.Response(JSON.stringify(body), {
    status: options.status ?? STATUS_BY_OUTCOME[outcome],
    headers: { 'content-type': 'application/json; charset=utf-8', ...options.headers, connection: 'close' },
  });
}

/** The masked answer to a fault of the service's own. */
export function internalRefusal(fetchAPI: ResponseFetchAPI): Response {
  return refusal(fetchAPI, 'internal', MASKED_MESSAGE);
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
export function surfaceError(outcome: CodedOutcome, message: string, http: SurfaceHttp): GraphQLError {
  const error = new GraphQLError(message, { extensions: { code: graphqlCode(outcome) } });
  surfaceErrors.set(error, http);
  return error;
}

/** The status and headers this surface gave an error it raised, if it raised it. */
export function httpOfSurfaceError(error: unknown): SurfaceHttp | undefined {
  return error !== null && typeof error === 'object' ? surfaceErrors.get(error) : undefined;
}
