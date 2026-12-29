// The answers this package words itself, and writing an answer.
import type { ServerResponse } from 'node:http';
import { OUTCOME_CODES } from 'graphql-command-runner';
import type { NodeResponse } from 'node-http-refusal';
import type { HostRefusal } from './host-decision.ts';

/** One whole answer. */
export interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** The most bytes the body of an answer to one of the host's refusals has. */
const MAX_REFUSAL_BODY_SIZE = 1024;

export function jsonAnswer(status: number, body: object, headers: Record<string, string> = {}): Answer {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }, body: JSON.stringify(body) };
}

function errorAnswer(status: number, code: string, message: string, headers?: Record<string, string>): Answer {
  return jsonAnswer(status, { errors: [{ message, extensions: { code } }] }, headers);
}

/** The answer to a request that can't be taken as it was sent. */
export function badRequest(status: number, message: string, headers?: Record<string, string>): Answer {
  return errorAnswer(status, OUTCOME_CODES.badInput.graphql, message, headers);
}

/** All a caller sees of a failure. The cause goes only to the host. */
export const FAILURE = errorAnswer(OUTCOME_CODES.internal.rest, OUTCOME_CODES.internal.graphql, 'Unexpected error.');

/** The answer to a request that the host's token check gave no caller for. */
export function refusalAnswer(refusal: HostRefusal): Answer {
  if (refusal.outcome === 'internal') return FAILURE;
  // A request here names its tenant in a header alone, so one with none chosen is bad input.
  const { rest, graphql } = OUTCOME_CODES[refusal.outcome === 'tenantNotNamed' ? 'badInput' : refusal.outcome];
  const noToken = refusal.outcome === 'unauthenticated';
  const saying = (message: string) => errorAnswer(rest, graphql, message, noToken ? { 'www-authenticate': 'Bearer' } : {});
  const answer = saying(refusal.message);
  if (Buffer.byteLength(answer.body) <= MAX_REFUSAL_BODY_SIZE) return answer;
  return saying(noToken ? 'A valid bearer token is required.' : 'The request was refused.');
}

/** Writes an answer to a request whose body has been read, so its connection can go on. Does nothing once the client has gone or the host has answered. */
export function send(given: NodeResponse, { status, headers, body }: Answer): void {
  // HTTP/2's response has the same methods, with types TypeScript can't join.
  const res = given as ServerResponse;
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, { ...headers, 'content-length': String(Buffer.byteLength(body)) });
  res.end(body);
}

/** Answers a failure, or cuts off an answer that had begun. Never throws, so that the failure itself is what the host gets. */
export function sendFailure(given: NodeResponse): void {
  const res = given as ServerResponse;
  try {
    if (!res.headersSent) return send(res, FAILURE);
  } catch {
    // Not even that could be written.
  }
  if (!res.writableEnded) res.destroy();
}
