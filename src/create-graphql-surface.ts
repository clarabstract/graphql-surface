import { DEFAULT_MAX_REQUEST_BODY_SIZE, isBodySizeLimit } from 'node-http-refusal';
import { admit } from './admission.ts';
import { FAILURE, badRequest, refusalAnswer, send, sendFailure } from './answers.ts';
import { readDecision } from './host-decision.ts';
import { readBodyAsRequest, refusedByHead } from './request-checks.ts';
import { answerFor } from './runner-answer.ts';
import type { GraphqlSurface, GraphqlSurfaceOptions } from './types.ts';

const OPTIONS: ReadonlySet<unknown> = new Set(['runner', 'maxRequestBodySize'] satisfies (keyof GraphqlSurfaceOptions)[]);

/**
 * Sets up the GraphQL endpoint of one service. It opens nothing and
 * fetches nothing. The host doesn't call it for a service whose
 * GraphQL is off.
 *
 * The host gives it no mode, no logger and no list of documents: the
 * endpoint is the same in production as in development, and the host
 * logs its failures.
 *
 * @throws {TypeError} An option isn't as `GraphqlSurfaceOptions`
 *   says, or there is one it doesn't list. The message names every
 *   such option, each on a line of its own, and no option's value.
 *
 * `GraphqlSurface` says what is served.
 *
 * @spec(partly: "framework-runtime:requirements.graphql.any-document-with-a-token")
 * Holding a document to the limits, roles and scopes is the runner's.
 */
export function createGraphqlSurface(options: GraphqlSurfaceOptions): GraphqlSurface {
  const given: Partial<GraphqlSurfaceOptions> = typeof options === 'object' && options !== null ? options : {};
  const { runner, maxRequestBodySize = DEFAULT_MAX_REQUEST_BODY_SIZE } = given;
  const problems: string[] = [];
  if (typeof runner?.execute !== 'function') problems.push('runner must be a command runner, with its execute');
  if (!isBodySizeLimit(maxRequestBodySize)) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  for (const name of Reflect.ownKeys(given)) {
    // Quoted as JSON, so that a name can't break its line.
    if (!OPTIONS.has(name)) problems.push(`${JSON.stringify(String(name))} is not an option`);
  }
  if (!runner || problems.length) throw new TypeError(`The GraphQL surface can't start:\n${problems.map((problem) => `- ${problem}`).join('\n')}`);

  return {
    /**
     * @spec(partly: "framework-runtime:requirements.graphql.any-document-with-a-token")
     * Checking the token is the host's. The document's limits, and the
     * roles and scopes its operation needs, are the runner's.
     * @spec(partly: "framework-runtime:requirements.errors.codes-per-surface")
     * The table of codes, and what each outcome is, are the runner's.
     */
    async handle(req, res, given) {
      const decision = readDecision(given);
      const body = await admit(req, res, {
        check() {
          if (!decision) throw new TypeError("The decision isn't one that the host's token check gives.");
          return 'refusal' in decision ? refusalAnswer(decision.refusal) : refusedByHead(req);
        },
        maxBodySize: maxRequestBodySize,
        tooLarge: () => badRequest(413, `The request body must not be over ${maxRequestBodySize} bytes.`),
        failure: FAILURE,
      });
      // Refused, or its client has gone.
      if (!Buffer.isBuffer(body) || !decision || !('caller' in decision)) return;

      try {
        const request = readBodyAsRequest(body);
        if ('refused' in request) return send(res, request.refused);
        send(res, answerFor(await runner.execute({ ...request, caller: decision.caller })));
      } catch (error) {
        sendFailure(res);
        throw error;
      }
    },
  };
}
