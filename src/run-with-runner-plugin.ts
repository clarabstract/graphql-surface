import { GraphQLError, print, type DocumentNode, type ExecutionResult } from 'graphql';
import type { Plugin } from 'graphql-yoga';
import type { CommandRunner, GraphQLResponse } from 'graphql-command-runner';
import { callerOf } from './authenticate-plugin.ts';
import { markExecuted } from './error-codes-plugin.ts';
import { MASKED_MESSAGE, errorDetails, graphqlCode, type Logger } from './logging.ts';

/** What the surface uses of the command runner: its schema, through `service`, and `execute`. */
export type Runner = Pick<CommandRunner, 'service' | 'execute'>;

/**
 * The document's text as the request gave it (for a registered document, the
 * registered text), which is what the runner takes. Yoga keeps it in the
 * context's `params`; if it is ever missing, the parsed document printed back
 * is the same operation.
 */
function documentText(contextValue: unknown, document: DocumentNode): string {
  const query = (contextValue as { params?: { query?: unknown } } | undefined)?.params?.query;
  return typeof query === 'string' ? query : print(document);
}

/** The runner's response, as the GraphQL errors Yoga's result processing expects. */
function asExecutionResult(response: GraphQLResponse): ExecutionResult {
  const result: ExecutionResult = {};
  if (Object.hasOwn(response, 'data')) result.data = (response.data ?? null) as ExecutionResult['data'];
  if (Array.isArray(response.errors)) {
    const errors: NonNullable<GraphQLResponse['errors']> = response.errors;
    result.errors = errors.map((raw) => {
      const error = new GraphQLError(raw.message, {
        ...(raw.path ? { path: raw.path } : {}),
        extensions: { code: raw.extensions?.code },
      });
      // GraphQLError takes locations only from nodes or a source; the runner gives them as they are.
      if (raw.locations) (error as { locations?: unknown }).locations = raw.locations.map(({ line, column }) => ({ line, column }));
      return error;
    });
  }
  return result;
}

const internalResult = (): ExecutionResult => ({ errors: [new GraphQLError(MASKED_MESSAGE, { extensions: { code: graphqlCode('internal') } })] });

/**
 * Every document Yoga has parsed and validated runs through `runner.execute`,
 * with the caller the token check put on this request, never through Yoga's
 * own executor. The runner's `response` is what is answered. Subscriptions
 * aren't served.
 */
export function useRunnerExecute(runner: Runner, logger: Logger): Plugin {
  return {
    onExecute({ setExecuteFn }) {
      setExecuteFn(async (args): Promise<ExecutionResult> => {
        const caller = callerOf(args.contextValue);
        if (!caller) {
          // The token check runs before every request, so this is a fault of ours.
          logger.error('a GraphQL document reached execution without a caller');
          return internalResult();
        }
        try {
          const result = await runner.execute({
            document: documentText(args.contextValue, args.document),
            variables: (args.variableValues as Record<string, unknown> | null | undefined) ?? null,
            operationName: args.operationName ?? null,
            caller,
          });
          // Only now is the answer the runner's: a fault of the surface's before this is answered 500.
          markExecuted((args.contextValue as { request?: unknown } | undefined)?.request);
          return asExecutionResult(result.response);
        } catch (error) {
          // execute never rejects; if it ever does, or answers in another shape, it is masked.
          logger.error('the command runner failed', { error: errorDetails(error) });
          return internalResult();
        }
      });
    },
    onSubscribe({ setSubscribeFn }) {
      setSubscribeFn(() => ({
        errors: [new GraphQLError('Subscriptions are not served.', { extensions: { code: graphqlCode('badInput') } })],
      }));
    },
  };
}
