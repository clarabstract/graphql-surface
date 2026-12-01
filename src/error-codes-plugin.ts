import { GraphQLError, type ExecutionResult } from 'graphql';
import type { Plugin } from 'graphql-yoga';
import { MASKED_MESSAGE, OUTCOME_CODES, OUTCOMES, type Logger, type Outcome } from 'graphql-command-runner';
import { STATUS_BY_OUTCOME, errorDetails } from './responses.ts';

const OUTCOME_BY_CODE = new Map<unknown, Outcome>(OUTCOMES.map((o) => [OUTCOME_CODES[o].graphql, o]));

// Yoga's own codes for a request it can't run: all bad input in the table.
const YOGA_REQUEST_CODES = new Set(['BAD_REQUEST', 'GRAPHQL_PARSE_FAILED', 'GRAPHQL_VALIDATION_FAILED', 'REQUEST_ENTITY_TOO_LARGE']);

interface HttpExtension {
  status?: number;
  headers?: Record<string, string>;
}

function outcomeOf(error: GraphQLError): Outcome | undefined {
  const code = error.extensions?.['code'];
  const known = OUTCOME_BY_CODE.get(code);
  if (known) return known;
  if (typeof code === 'string' && YOGA_REQUEST_CODES.has(code)) return 'badInput';
  // No code and nothing thrown underneath: graphql-js's own syntax and input errors.
  if (code === undefined && (error.originalError === undefined || error.originalError instanceof GraphQLError)) return 'badInput';
  return undefined;
}

/**
 * Rewrites every error Yoga is about to send so it carries one of the
 * table's GraphQL codes and nothing else: Yoga's own codes become
 * `BAD_USER_INPUT`, anything unrecognised is masked and logged, and every
 * other extension (Yoga's `originalError` for a body that isn't JSON, for
 * one) is dropped. A request that never ran gets the outcome's HTTP status;
 * one that ran answers 200, as GraphQL does.
 */
export function useTableErrorCodes(logger: Logger): Plugin {
  function rewrite(result: ExecutionResult): ExecutionResult {
    if (!result || typeof result !== 'object' || !Array.isArray(result.errors) || result.errors.length === 0) return result;
    const ran = Object.hasOwn(result, 'data');
    const errors = result.errors.map((raw) => {
      const error = raw instanceof GraphQLError ? raw : new GraphQLError(MASKED_MESSAGE, { originalError: raw as Error });
      let outcome = raw instanceof GraphQLError ? outcomeOf(error) : undefined;
      if (outcome === undefined) {
        logger.error('An error with no code from the table reached the GraphQL answer', { error: errorDetails(error.originalError ?? error) });
        outcome = 'internal';
      }
      const http = (error.extensions?.['http'] ?? {}) as HttpExtension;
      const status = ran ? 200 : typeof http.status === 'number' && http.status >= 400 ? http.status : STATUS_BY_OUTCOME[outcome];
      return new GraphQLError(outcome === 'internal' ? MASKED_MESSAGE : error.message, {
        nodes: error.nodes,
        source: error.source,
        positions: error.positions,
        path: error.path,
        extensions: { code: OUTCOME_CODES[outcome].graphql, http: { status, ...(http.headers ? { headers: http.headers } : {}) } },
      });
    });
    return { ...result, errors };
  }
  return {
    onResultProcess({ result, setResult }) {
      if (Array.isArray(result)) setResult(result.map(rewrite));
      else if (result && typeof result === 'object' && !(Symbol.asyncIterator in result)) setResult(rewrite(result as ExecutionResult));
    },
  };
}
