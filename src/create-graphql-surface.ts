import type { IncomingMessage, ServerResponse } from 'node:http';
import { isSchema } from 'graphql';
import { createYoga } from 'graphql-yoga';
import type { Logger } from 'graphql-command-runner';
import { useAuthenticateFirst, type Authenticate } from './authenticate-plugin.ts';
import { useRequestBodyLimit } from './body-limit-plugin.ts';
import { useNoHealthCheck } from './no-health-check-plugin.ts';
import { useTableErrorCodes } from './error-codes-plugin.ts';
import { registeredDocumentProblems, useRegisteredDocuments, type Mode } from './registered-documents.ts';
import { useJsonPostOnly } from './request-form-plugin.ts';
import { useRunnerExecute, type Runner } from './run-with-runner-plugin.ts';
import { yogaLogger } from './yoga-logger.ts';

export const GRAPHQL_PATH = '/graphql';
export const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024;

export interface GraphqlSurfaceOptions {
  /** The command runner: its schema, and its `execute`, which runs every document. */
  runner: Runner;
  /** The one token check. The surface verifies no tokens itself. */
  authenticate: Authenticate;
  /** `production` (the default) runs only registered documents; `development` runs any document. */
  mode?: Mode;
  /** Registered documents, by ID. */
  registeredDocuments?: Readonly<Record<string, string>>;
  /** The largest request body accepted, in bytes. 1 MiB by default. */
  maxRequestBodySize?: number;
  logger?: Logger;
}

export interface GraphqlSurface {
  readonly path: '/graphql';
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

const consoleLogger: Logger = {
  error: (message, details) => console.error(message, details ?? ''),
  warn: (message, details) => console.warn(message, details ?? ''),
};

/**
 * The service's logger, made safe to call from any hook: a logger that throws
 * would otherwise fail the request, and whatwg-node answers a hook's failure
 * with the error's stack as the body.
 */
function neverThrows(logger: Logger): Logger {
  const call = (write: Logger['error'], message: string, details?: Record<string, unknown>) => {
    try {
      write.call(logger, message, details);
    } catch {
      // Nothing better to do with a log line that can't be written.
    }
  };
  return {
    error: (message, details) => call(logger.error, message, details),
    warn: (message, details) => call(logger.warn, message, details),
  };
}

function readDocuments(given: unknown, problems: string[]): Map<string, string> {
  const documents = new Map<string, string>();
  if (given === undefined) return documents;
  if (given === null || typeof given !== 'object' || Array.isArray(given)) {
    problems.push('registeredDocuments must be an object from ID to document text');
    return documents;
  }
  for (const [id, text] of Object.entries(given)) {
    if (id === '') problems.push('a registered document has an empty ID');
    else if (typeof text !== 'string') problems.push(`registered document ${JSON.stringify(id)} is not text`);
    else documents.set(id, text);
  }
  return documents;
}

/**
 * The GraphQL endpoint, for the host's router to send `/graphql` to. Throws a
 * TypeError naming every problem with the options, including any registered
 * document that doesn't parse, isn't valid against the schema or uses
 * introspection.
 */
export function createGraphqlSurface(options: GraphqlSurfaceOptions): GraphqlSurface {
  const problems: string[] = [];
  const runner = options?.runner;
  if (!runner || !isSchema(runner.schema) || typeof runner.execute !== 'function') {
    problems.push('runner must be a command runner with a schema and execute');
  }
  if (typeof options?.authenticate !== 'function') problems.push('authenticate must be a function');
  const mode = options?.mode ?? 'production';
  if (mode !== 'production' && mode !== 'development') problems.push("mode must be 'production' or 'development'");
  const maxRequestBodySize = options?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!Number.isSafeInteger(maxRequestBodySize) || maxRequestBodySize < 1) {
    problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  }
  const documents = readDocuments(options?.registeredDocuments, problems);
  if (problems.length === 0) problems.push(...registeredDocumentProblems(runner.schema, documents));
  if (problems.length) throw new TypeError(`The GraphQL surface can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  const logger = neverThrows(options.logger ?? consoleLogger);
  const yoga = createYoga({
    schema: runner.schema,
    graphqlEndpoint: GRAPHQL_PATH,
    // Off: everything a request can reach without a document, and every way
    // in but a JSON POST.
    graphiql: false,
    landingPage: false,
    cors: false,
    batching: false,
    multipart: false,
    requestId: false,
    // Replaced by useRequestBodyLimit, which answers 413 for a chunked body too.
    maxRequestBodySize: false,
    // isDev must be given: left out, Yoga reads NODE_ENV and would send causes.
    maskedErrors: { isDev: false },
    logging: yogaLogger(logger),
    plugins: [
      // Puts its hook ahead of every other plugin's onRequest.
      useAuthenticateFirst(options.authenticate, logger),
      useNoHealthCheck(),
      useJsonPostOnly(),
      useRequestBodyLimit(maxRequestBodySize, logger),
      ...useRegisteredDocuments(mode, documents),
      useRunnerExecute(runner, logger),
      useTableErrorCodes(logger),
    ],
  });

  return {
    path: GRAPHQL_PATH,
    handle(req, res) {
      // The host routes only /graphql here; anything else is refused rather
      // than left to Yoga's looser endpoint match.
      const url = req.url ?? '/';
      const query = url.indexOf('?');
      if ((query === -1 ? url : url.slice(0, query)) !== GRAPHQL_PATH) {
        res.writeHead(404, { 'content-length': '0', connection: 'close' }).end();
        return;
      }
      return yoga(req, res) as Promise<void>;
    },
  };
}
