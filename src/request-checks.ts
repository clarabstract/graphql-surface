// What a request is refused for before anything runs: first by its method and
// headers alone, then by its body.
import type { ExecuteRequest } from 'graphql-command-runner';
import { answerMediaType, utf8MediaType, type NodeRequest } from 'node-http-refusal';
import { badRequest, type Answer } from './answers.ts';

/** Every value sent of one header, in order. Node's `headers` drops some that were repeated. */
function valuesOf(req: NodeRequest, name: string): string[] {
  return req.rawHeaders.filter((_, i) => i % 2 === 1 && req.rawHeaders[i - 1]!.toLowerCase() === name);
}

/** Why a request is refused by its method and headers, if it is, in the contract's order. A stated length is left to `admitRequest`. */
export function refusedByHead(req: NodeRequest): Answer | undefined {
  /** Whether the header was sent, and isn't `coding` once. */
  const isOther = (name: string, coding: string) => {
    const values = valuesOf(req, name);
    return values.length > 0 && !(values.length === 1 && values[0]!.trim().toLowerCase() === coding);
  };
  if (req.method !== 'POST') return badRequest(405, 'Send the document in a POST.', { allow: 'POST' });
  // Nothing here decompresses a body, and Node undoes only the chunked coding.
  if (isOther('content-encoding', 'identity') || isOther('transfer-encoding', 'chunked')) {
    return badRequest(415, 'Send the request body uncompressed.', { 'accept-encoding': 'identity' });
  }
  const types = valuesOf(req, 'content-type');
  if (types.length !== 1 || utf8MediaType(types[0]) !== 'application/json') return badRequest(415, 'Send the request body as application/json, in UTF-8.');
  if (!answerMediaType(req.headers.accept, ['application/json'])) return badRequest(406, 'The answer is application/json, which the Accept header rules out.');
  return undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What a body asks to run, or the refusal of one that asks for nothing. */
export function readBodyAsRequest(body: Buffer): Omit<ExecuteRequest, 'caller'> | { readonly refused: Answer } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return { refused: badRequest(400, 'The request body is not JSON in UTF-8.') };
  }
  if (!isObject(parsed)) return { refused: badRequest(400, 'The request body must be one JSON object.') };
  const { query, variables, operationName } = parsed;
  if (typeof query !== 'string') return { refused: badRequest(400, 'The request body must have the document in query, as a string.') };
  if (variables !== undefined && variables !== null && !isObject(variables)) return { refused: badRequest(400, 'The variables must be an object or null.') };
  if (operationName !== undefined && operationName !== null && typeof operationName !== 'string') return { refused: badRequest(400, 'The operationName must be a string or null.') };
  return { document: query, variables, operationName };
}
