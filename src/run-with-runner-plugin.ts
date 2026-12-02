import { GraphQLError, type ExecutionResult } from 'graphql';
import type { Plugin } from 'graphql-yoga';
import { MASKED_MESSAGE, outcomeCode, type CommandRunner, type Logger } from 'graphql-command-runner';
import { callerOf } from './authenticate-plugin.ts';
import { markExecuted } from './error-codes-plugin.ts';

export type Runner = Pick<CommandRunner, 'schema' | 'execute' | 'documentProblems'>;

/**
 * Every document Yoga has parsed and validated runs through `runner.execute`,
 * with the caller the token check put on this request, never through Yoga's
 * own executor. Subscriptions aren't served.
 */
export function useRunnerExecute(runner: Runner, logger: Logger): Plugin {
  return {
    onExecute({ setExecuteFn }) {
      setExecuteFn((args): Promise<ExecutionResult> | ExecutionResult => {
        markExecuted((args.contextValue as { request?: unknown } | undefined)?.request);
        const caller = callerOf(args.contextValue);
        if (!caller) {
          // The token check runs before every request, so this is a fault of ours.
          logger.error('a GraphQL document reached execution without a caller');
          return { errors: [new GraphQLError(MASKED_MESSAGE, { extensions: { code: outcomeCode('internal', 'graphql') } })] };
        }
        return runner.execute({
          document: args.document,
          variables: (args.variableValues as Record<string, unknown> | null | undefined) ?? null,
          operationName: args.operationName ?? null,
          caller,
        });
      });
    },
    onSubscribe({ setSubscribeFn }) {
      setSubscribeFn(() => ({
        errors: [new GraphQLError('Subscriptions are not served.', { extensions: { code: outcomeCode('badInput', 'graphql') } })],
      }));
    },
  };
}
