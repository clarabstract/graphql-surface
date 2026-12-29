// The answer to a document the runner has dealt with, from what `execute` gave.
import { OUTCOME_CODES, type ExecuteResult, type GraphQLResponse } from 'graphql-command-runner';
import { jsonAnswer, type Answer } from './answers.ts';

const MAX_ERRORS = 10;
const MAX_LOCATIONS = 10;
const MAX_MESSAGE_LENGTH = 500;
const TOO_LONG = 'The request was refused. The reason is too long to send.';

type RunnerError = NonNullable<GraphQLResponse['errors']>[number];
/** Every member a result can have, none of it checked yet. */
type Unchecked = { readonly [K in 'result' | 'errors' | 'message' | 'scope' | 'response']?: unknown };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Looks at every index: `every` skips the ones that were never set, which JSON then writes as null. */
const isListOf = (value: unknown, isOne: (entry: unknown) => boolean): value is unknown[] => Array.isArray(value) && value.findIndex((entry) => !isOne(entry)) === -1;

/**
 * The answer for how a document ended. Throws when `given` isn't what
 * `ExecuteResult` says for its outcome: its form decides whether data or a
 * refusal is sent, and with which status.
 */
export function answerFor(given: ExecuteResult): Answer {
  const { outcome } = given;
  switch (outcome) {
    case 'ok':
    case 'notFound':
    case 'declaredError': {
      const { result, errors, response } = given as Unchecked;
      const hasItsErrors = outcome === 'ok' || (isListOf(errors, isDeclaredError) && errors.length > 0);
      if (result === undefined || !hasItsErrors || !isObject(response) || !isObject(response.data) || response.errors !== undefined) throw malformed();
      return jsonAnswer(200, { data: response.data });
    }
    case 'badInput':
    case 'missingScope':
    case 'notAllowed':
    case 'outdated':
    case 'internal': {
      const { rest: status, graphql: code } = OUTCOME_CODES[outcome];
      const { message, scope, response } = given as Unchecked;
      if (typeof message !== 'string' || (outcome === 'missingScope' && typeof scope !== 'string') || !isObject(response) || response.data !== undefined) throw malformed();
      const { errors } = response;
      if (!isListOf(errors, (error) => isRunnerError(error, code)) || errors.length === 0) throw malformed();
      return jsonAnswer(status, { errors: errors.slice(0, MAX_ERRORS).map((error) => bounded(error as RunnerError)) });
    }
    default:
      throw malformed();
  }
}

function malformed(): Error {
  return new Error("The runner's execute gave something that is none of its results.");
}

function isDeclaredError(error: unknown): boolean {
  return isObject(error) && typeof error.__typename === 'string' && typeof error.message === 'string';
}

function isRunnerError(error: unknown, code: string): boolean {
  if (!isObject(error) || typeof error.message !== 'string' || !isObject(error.extensions) || error.extensions.code !== code) return false;
  return error.locations === undefined || isListOf(error.locations, (at) => isObject(at) && Number.isInteger(at.line) && Number.isInteger(at.column));
}

/** What is sent of an error, so that a refusal never grows with what the caller sent. */
function bounded({ message, locations, extensions: { code } }: RunnerError): RunnerError {
  return {
    message: message.length > MAX_MESSAGE_LENGTH ? TOO_LONG : message,
    ...(locations && { locations: locations.slice(0, MAX_LOCATIONS).map(({ line, column }) => ({ line, column })) }),
    extensions: { code },
  };
}
