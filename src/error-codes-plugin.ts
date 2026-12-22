import { GraphQLError, type ExecutionResult } from 'graphql';
import type { Plugin } from 'graphql-yoga';
import { OUTCOME_CODES } from 'graphql-command-runner';
import { MASKED_MESSAGE, errorDetails, graphqlCode, type CodedOutcome, type Logger } from './logging.ts';
import { STATUS_BY_OUTCOME, httpOfSurfaceError } from './responses.ts';

// Every GraphQL code in the runner's table. FORBIDDEN stands for both
// missingScope and notAllowed, which answer the same here.
const OUTCOME_BY_CODE = new Map<unknown, CodedOutcome>();
for (const [outcome, codes] of Object.entries(OUTCOME_CODES)) {
  if (codes.graphql !== null && !OUTCOME_BY_CODE.has(codes.graphql)) OUTCOME_BY_CODE.set(codes.graphql, outcome as CodedOutcome);
}

// Yoga's own codes for a request it can't run (checked against Yoga 6.1.1 and
// @graphql-tools/executor): all bad input in the table.
const YOGA_REQUEST_CODES = new Set([
  'BAD_REQUEST',
  'GRAPHQL_PARSE_FAILED',
  'GRAPHQL_VALIDATION_FAILED',
  'OPERATION_RESOLUTION_FAILURE',
  'REQUEST_ENTITY_TOO_LARGE',
]);

/** Requests whose document reached `runner.execute`. */
const executed = new WeakSet<object>();

/** Records that this request's document went to `execute`, so its errors are judged as the runner's. */
export function markExecuted(request: unknown): void {
  if (request !== null && typeof request === 'object') executed.add(request);
}

/**
 * The outcome an error stands for, or undefined when it can't be trusted to
 * reach the caller as it is. Before execution, Yoga's request codes and
 * graphql-js's own code-less errors (syntax, validation) are bad input. After
 * it, only the table's codes count: a code-less error there came from
 * somewhere the runner didn't mask.
 */
function outcomeOf(error: GraphQLError, ran: boolean): CodedOutcome | undefined {
  const code = error.extensions?.['code'];
  const known = OUTCOME_BY_CODE.get(code);
  if (known) return known;
  if (ran) return undefined;
  if (typeof code === 'string' && YOGA_REQUEST_CODES.has(code)) return 'badInput';
  if (code === undefined && (error.originalError === undefined || error.originalError instanceof GraphQLError)) return 'badInput';
  return undefined;
}

/**
 * Rewrites every answer Yoga is about to send so each error carries one of
 * the table's GraphQL codes and nothing else: Yoga's own codes become
 * `BAD_USER_INPUT`, anything unrecognised is masked and logged, and every
 * other extension, every `http` status or header not set by this surface,
 * and the result's top-level `extensions` are dropped. A request that never
 * ran gets its outcome's HTTP status; one that ran answers 200.
 */
export function useTableErrorCodes(logger: Logger): Plugin {
  function rewrite(result: ExecutionResult, ran: boolean): ExecutionResult {
    if (!result || typeof result !== 'object') return result;
    const out: ExecutionResult = {};
    if (Object.hasOwn(result, 'data')) out.data = result.data ?? null;
    if (!Array.isArray(result.errors) || result.errors.length === 0) return out;
    out.errors = result.errors.map((raw) => {
      const error = raw instanceof GraphQLError ? raw : new GraphQLError(MASKED_MESSAGE, { originalError: raw as Error });
      let outcome = raw instanceof GraphQLError ? outcomeOf(error, ran) : undefined;
      if (outcome === undefined) {
        logger.error('An error with no code from the table reached the GraphQL answer', { error: errorDetails(error.originalError ?? error) });
        outcome = 'internal';
      }
      const own = httpOfSurfaceError(raw);
      const status = ran ? 200 : (own?.status ?? STATUS_BY_OUTCOME[outcome]);
      const rewritten = new GraphQLError(outcome === 'internal' ? MASKED_MESSAGE : error.message, {
        nodes: error.nodes,
        source: error.source,
        positions: error.positions,
        path: error.path,
        extensions: { code: graphqlCode(outcome), http: { status, ...(own?.headers ? { headers: own.headers } : {}) } },
      });
      // The runner's errors come with locations and no source to work them out from.
      if (rewritten.locations === undefined && error.locations !== undefined) {
        (rewritten as { locations?: unknown }).locations = error.locations;
      }
      return rewritten;
    });
    return out;
  }
  return {
    onResultProcess({ request, result, setResult }) {
      try {
        const ran = executed.has(request);
        if (Array.isArray(result)) setResult(result.map((r) => rewrite(r, ran)));
        else if (result && typeof result === 'object' && !(Symbol.asyncIterator in result)) setResult(rewrite(result as ExecutionResult, ran));
      } catch (error) {
        logger.error('Could not rewrite a GraphQL answer', { error: errorDetails(error) });
        const masked = new GraphQLError(MASKED_MESSAGE, { extensions: { code: graphqlCode('internal'), http: { status: 500 } } });
        setResult({ errors: [masked] });
      }
    },
  };
}
