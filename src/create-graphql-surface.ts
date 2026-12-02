import type { IncomingMessage, ServerResponse } from 'node:http';
import { isSchema } from 'graphql';
import { createYoga } from 'graphql-yoga';
import { MASKED_MESSAGE, outcomeCode, type Logger } from 'graphql-command-runner';
import { useAuthenticateFirst, type Authenticate } from './authenticate-plugin.ts';
import { useRequestBodyLimit } from './body-limit-plugin.ts';
import { assertConnectionInternals, closeConnectionAfterAnswer, takeRequestInTurn } from './connection.ts';
import { useNoHealthCheck } from './no-health-check-plugin.ts';
import { useTableErrorCodes } from './error-codes-plugin.ts';
import { registeredDocumentProblems, runsAnyDocument, useRegisteredDocuments } from './registered-documents.ts';
import { useJsonPostOnly } from './request-form-plugin.ts';
import { errorDetails, internalRefusal } from './responses.ts';
import { useRunnerExecute, type Runner } from './run-with-runner-plugin.ts';
import { yogaLogger } from './yoga-logger.ts';

export const GRAPHQL_PATH = '/graphql';
export const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024;

export interface GraphqlSurfaceOptions {
  /** The command runner: its schema, and its `execute`, which runs every document. */
  runner: Runner;
  /** The one token check. The surface verifies no tokens itself. */
  authenticate: Authenticate;
  /**
   * The service's mode. Exactly `'development'` runs any document; anything
   * else (`'test'`, `'production'`, another string, or nothing) runs only
   * registered documents and refuses introspection.
   */
  mode?: string;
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
  // Fails loudly on a Node that lacks what the connection handling relies on.
  assertConnectionInternals();
  const problems: string[] = [];
  const runner = options?.runner;
  if (!runner || !isSchema(runner.schema) || typeof runner.execute !== 'function' || typeof runner.documentProblems !== 'function') {
    problems.push('runner must be a command runner with a schema, execute and documentProblems');
  }
  if (typeof options?.authenticate !== 'function') problems.push('authenticate must be a function');
  const anyDocument = runsAnyDocument(options?.mode);
  const maxRequestBodySize = options?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!Number.isSafeInteger(maxRequestBodySize) || maxRequestBodySize < 1) {
    problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  }
  const documents = readDocuments(options?.registeredDocuments, problems);
  if (problems.length === 0) problems.push(...registeredDocumentProblems(runner, documents));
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
      ...useRegisteredDocuments(anyDocument, documents),
      useRunnerExecute(runner, logger),
      useTableErrorCodes(logger),
    ],
  });

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The host routes only /graphql here; anything else is refused rather
    // than left to Yoga's looser endpoint match.
    const url = req.url ?? '/';
    const query = url.indexOf('?');
    if ((query === -1 ? url : url.slice(0, query)) !== GRAPHQL_PATH) {
      closeConnectionAfterAnswer(req);
      res.writeHead(404, { 'content-length': '0', connection: 'close' }).end();
      return;
    }
    // Yoga builds the request's URL from the Host header before any hook
    // runs, and a malformed one throws there. The surface never uses Host
    // (the service's public address comes from its settings), so it gets a
    // fixed one.
    req.headers.host = 'localhost';
    let response: Response;
    try {
      // The same server context Yoga's own request listener gives: the plugins read req and res from it.
      const serverContext = { req, res } as unknown as Parameters<typeof yoga.handleNodeRequestAndResponse>[2];
      response = await yoga.handleNodeRequestAndResponse(req, res, serverContext);
    } catch (error) {
      logger.error('the GraphQL server failed outside its hooks', { error: errorDetails(error) });
      response = internalRefusal(yoga.fetchAPI);
    }
    await send(req, res, response, logger);
  }

  return {
    path: GRAPHQL_PATH,
    handle(req, res) {
      return takeRequestInTurn(req, res, () => serve(req, res));
    },
  };
}

/**
 * Writes Yoga's answer to Node's response. Done here rather than by Yoga's
 * own request listener, which answers anything thrown outside a hook with
 * the error's stack as the body. An answer that closes the connection gets
 * the bounded discard, so it reaches a client still sending its body.
 */
async function send(req: IncomingMessage, res: ServerResponse, response: Response, logger: Logger): Promise<void> {
  if (response.headers.get('connection')?.toLowerCase() === 'close') closeConnectionAfterAnswer(req);
  let status = response.status;
  const headers: Record<string, string> = {};
  let body: Buffer;
  try {
    body = Buffer.from(await response.arrayBuffer());
    response.headers.forEach((value, name) => {
      headers[name] = value;
    });
  } catch (error) {
    logger.error('could not read the GraphQL answer', { error: errorDetails(error) });
    closeConnectionAfterAnswer(req);
    status = 500;
    body = Buffer.from(JSON.stringify({ errors: [{ message: MASKED_MESSAGE, extensions: { code: outcomeCode('internal', 'graphql') } }] }));
    headers['content-type'] = 'application/json; charset=utf-8';
    headers['connection'] = 'close';
  }
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  headers['content-length'] = String(body.byteLength);
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}
