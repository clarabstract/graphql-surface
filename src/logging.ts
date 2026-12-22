import type { FailureLogger } from 'jwt-tenant-auth';
import { OUTCOME_CODES, type Outcome } from 'graphql-command-runner';

/** Where the surface logs: jwt-tenant-auth's `FailureLogger`, `{ error, warn }`. */
export type Logger = FailureLogger;

/** The message of every internal error a caller sees, the same as the runner's. */
export const MASKED_MESSAGE = 'Unexpected error.';

/** The outcomes that have a GraphQL code: every one an error can carry. */
export type CodedOutcome = Exclude<Outcome, 'ok' | 'notFound' | 'declaredError'>;

/** An outcome's `extensions.code`, from the runner's table. */
export function graphqlCode(outcome: CodedOutcome): string {
  return OUTCOME_CODES[outcome].graphql;
}

/** Writes to the console. */
export const consoleLogger: Logger = {
  error: (message, details) => console.error(message, details ?? ''),
  warn: (message, details) => console.warn(message, details ?? ''),
};

/** The same logger, but one whose failure is swallowed: a log line never fails a request. */
export function neverThrowingLogger(logger: Logger): Logger {
  const call = (level: 'error' | 'warn', message: string, details?: Record<string, unknown>) => {
    try {
      const out = (logger as unknown as Record<string, unknown>)[level];
      if (typeof out === 'function') {
        const result = out.call(logger, message, details) as unknown;
        if (result instanceof Promise) result.catch(() => {});
      }
    } catch {
      // A log sink that fails must not fail the request.
    }
  };
  return { error: (message, details) => call('error', message, details), warn: (message, details) => call('warn', message, details) };
}

/** An error as plain data for a log line: name, message, stack and up to three causes. */
export function errorDetails(error: unknown, depth = 0): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const read = (key: string): unknown => {
    try {
      return (error as unknown as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  };
  const name = read('name');
  const message = read('message');
  const stack = read('stack');
  const cause = read('cause');
  return {
    name: typeof name === 'string' ? name : 'Error',
    ...(typeof message === 'string' ? { message } : {}),
    ...(typeof stack === 'string' ? { stack } : {}),
    ...(cause !== undefined && depth < 3 ? { cause: errorDetails(cause, depth + 1) } : {}),
  };
}
