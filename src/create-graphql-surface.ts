import type { IncomingMessage, ServerResponse } from 'node:http';
import { isSchema } from 'graphql';
import { createYoga } from 'graphql-yoga';
import { useBoundedDocuments } from './bounded-documents-plugin.ts';
import { DEFAULT_MAX_REQUEST_BODY_SIZE, closeConnectionAfterAnswer, isBodySizeLimit, takeRequestInTurn } from 'node-http-refusal';
import { useAuthenticateFirst, type SurfaceTokenCheck } from './authenticate-plugin.ts';
import { MASKED_MESSAGE, consoleLogger, errorDetails, graphqlCode, neverThrowingLogger, type Logger } from './logging.ts';
import { useRequestBodyLimit } from './body-limit-plugin.ts';
import { useNoHealthCheck } from './no-health-check-plugin.ts';
import { useTableErrorCodes } from './error-codes-plugin.ts';
import { registeredDocumentProblems, runsAnyDocument, useRegisteredDocuments } from './registered-documents.ts';
import { useJsonPostOnly } from './request-form-plugin.ts';
import { internalRefusal } from './responses.ts';
import { useRunnerExecute, type Runner } from './run-with-runner-plugin.ts';
import { yogaLogger } from './yoga-logger.ts';

export const GRAPHQL_PATH = '/graphql';

export interface GraphqlSurfaceOptions {
  /** The command runner: the schema it serves (`service.schema`), and its `execute`, which runs every document. */
  runner: Runner;
  /** The one token check, from jwt-tenant-auth's `createTokenCheck`. The surface verifies no tokens itself. */
  tokenCheck: SurfaceTokenCheck;
  /**
   * The service's mode. Exactly `'development'` runs any document; anything
   * else (`'test'`, `'production'`, another string, or nothing) runs only
   * registered documents and refuses introspection.
   */
  mode?: string;
  /**
   * Registered documents, by ID. Give the runner the same texts as the
   * service's `documents`, so that it checks them fully before it starts.
   */
  registeredDocuments?: Readonly<Record<string, string>>;
  /** The largest request body accepted, in bytes. 1 MiB by default. */
  maxRequestBodySize?: number;
  /** Where failures are logged. Console by default; one that throws is ignored. */
  logger?: Logger;
}

export interface GraphqlSurface {
  readonly path: '/graphql';
  /** The request listener for `path`, for both `request` and `checkContinue`. It serves any request it is given: mount it at `path` exactly. */
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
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
 * document that doesn't parse, isn't valid against the schema, isn't one
 * operation selecting one root field, or uses introspection.
 */
export function createGraphqlSurface(options: GraphqlSurfaceOptions): GraphqlSurface {
  const problems: string[] = [];
  const runner = options?.runner;
  if (!runner || !isSchema(runner.service?.schema) || typeof runner.execute !== 'function') {
    problems.push('runner must be a command runner, with service.schema and execute');
  }
  if (typeof options?.tokenCheck?.authenticate !== 'function') problems.push('tokenCheck must be a token check, with authenticate');
  const anyDocument = runsAnyDocument(options?.mode);
  const maxRequestBodySize = options?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!isBodySizeLimit(maxRequestBodySize)) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  const documents = readDocuments(options?.registeredDocuments, problems);
  if (problems.length === 0) problems.push(...registeredDocumentProblems(runner.service.schema, documents));
  if (problems.length) throw new TypeError(`The GraphQL surface can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  // Safe to call from any hook: a logger that throws would otherwise fail the
  // request, and whatwg-node answers a hook's failure with the error's stack.
  const logger = neverThrowingLogger(options.logger ?? consoleLogger);
  const yoga = createYoga({
    // The schema as the runner serves it. It has no resolvers: every document runs through execute.
    schema: runner.service.schema,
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
      useAuthenticateFirst(options.tokenCheck, logger),
      useNoHealthCheck(),
      useJsonPostOnly(),
      useRequestBodyLimit(maxRequestBodySize, logger),
      useBoundedDocuments(),
      ...useRegisteredDocuments(anyDocument, documents),
      useRunnerExecute(runner, logger),
      useTableErrorCodes(logger),
    ],
  });

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {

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
 * the error's stack as the body. An answer with `Connection: close` ends the
 * connection once it is written; over HTTP/2 it ends its stream instead, and
 * the header is not sent.
 */
async function send(req: IncomingMessage, res: ServerResponse, response: Response, logger: Logger): Promise<void> {
  if (response.headers.get('connection')?.toLowerCase() === 'close') closeConnectionAfterAnswer(req, res);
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
    closeConnectionAfterAnswer(req, res);
    status = 500;
    body = Buffer.from(JSON.stringify({ errors: [{ message: MASKED_MESSAGE, extensions: { code: graphqlCode('internal') } }] }));
    headers['content-type'] = 'application/json; charset=utf-8';
    headers['connection'] = 'close';
  }
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  // HTTP/2 forbids the header: there it only marks, for this function, an answer that ends its stream.
  const endsStream = req.httpVersionMajor === 2 && headers['connection'] === 'close';
  if (req.httpVersionMajor === 2) delete headers['connection'];
  headers['content-length'] = String(body.byteLength);
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
  // Over HTTP/2 a HEAD's stream can only be ended once its answer has been.
  if (endsStream && req.method === 'HEAD') closeConnectionAfterAnswer(req, res);
}
