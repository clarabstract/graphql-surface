// https://github.com/clarabstract/spec-component/blob/v0.3/references/library.md

import type { CommandRunner } from 'graphql-command-runner';
import type {
  Authenticated,
  CheckFailed,
  Refused,
  TenantNotNamed,
} from 'jwt-tenant-auth';
import type { NodeRequest, NodeResponse } from 'node-http-refusal';

/** Everything `createGraphqlSurface` takes. */
export interface GraphqlSurfaceOptions {
  /** The service's runner. Its `execute` runs every document. */
  readonly runner: Pick<CommandRunner, 'execute'>;
  /**
   * The most bytes a request's body may have, a whole number from 1
   * up. Default: 1048576, which is 1 MiB.
   */
  readonly maxRequestBodySize?: number;
}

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
export declare function createGraphqlSurface(
  options: GraphqlSurfaceOptions,
): GraphqlSurface;

/**
 * What the host's token check found for one request:
 *
 * - `Authenticated`: a caller. Only with this can anything run.
 * - `TenantNotNamed`: a valid token, with no tenant chosen yet. It is
 *   refused here as bad input.
 * - `Refused` or `CheckFailed`: a refusal.
 */
export type GraphqlHostDecision =
  | Authenticated
  | TenantNotNamed
  | Refused
  | CheckFailed;

/**
 * The GraphQL endpoint of one service, ready to be mounted. It checks
 * no token and never sees one: the host does that, and hands over
 * what it found with each request.
 *
 * It takes one GraphQL document in each request, sent as a JSON POST,
 * and answers when the document has run. It runs any document a
 * caller sends, introspection included, in every mode. It has no
 * explorer page, health check, subscriptions, batches or uploads.
 *
 * **What comes first.** With a decision that has no caller, the
 * answer is the one `answerGraphqlRefusal` gives, and none of the
 * body is read. With anything that isn't a `GraphqlHostDecision`, it
 * is the 500 under "Failures".
 *
 * What was given is told apart by `ok` and `outcome` alone, compared
 * exactly and never by truthiness. A caller is `ok: true` with a
 * `caller` that is an object, and no `outcome`. A refusal is
 * `ok: false` with `outcome` exactly one of `unauthenticated`,
 * `notAllowed`, `badInput`, `tenantNotNamed` and `internal`, and a
 * `message` that is a string for all but `internal`. Anything else
 * isn't a `GraphqlHostDecision`: nothing given, a promise, an `ok` of
 * `1` or `'true'`, an outcome not listed. Whether the caller itself
 * is well formed is the runner's to check and isn't repeated here.
 *
 * With a caller, the first row that fits applies, before any of the
 * body is read and before any `100 Continue`. Each has the code
 * `BAD_USER_INPUT`:
 *
 * | Request | Answer |
 * | --- | --- |
 * | any method but POST | 405, `Allow: POST` |
 * | a `Content-Encoding` other than `identity` | 415 |
 * | a `Transfer-Encoding` other than `chunked` | 415 |
 * | a `Content-Type` other than `application/json` | 415 |
 * | an `Accept` that rules out `application/json` | 406 |
 * | a stated length over `maxRequestBodySize` | 413 |
 *
 * So a GET runs nothing, whatever its address holds, and an OPTIONS,
 * which is how a browser asks before a page of another origin may
 * call, gets the 405. No answer has a CORS header. A `Content-Type`
 * that names a charset other than UTF-8 is refused too. Both rows
 * about an encoding also give `Accept-Encoding: identity`.
 *
 * Then the body is read, up to `maxRequestBodySize`, and a longer one
 * gets the 413 as well. After an answer given without reading the
 * whole body, the connection closes on HTTP/1.1, and the stream ends
 * on HTTP/2.
 *
 * **The body** is a JSON object in UTF-8 with these members:
 *
 * | Member | Value |
 * | --- | --- |
 * | `query` | the document's text, a string; required |
 * | `variables` | an object or null |
 * | `operationName` | a string or null |
 *
 * Any other member is ignored, whatever it holds. That goes for
 * `extensions` too, so a request that names a document by an ID or a
 * hash and sends no `query` is refused. A body that isn't such an
 * object gets a 400 with the code `BAD_USER_INPUT`. A JSON array,
 * which is a batch, is one of those. Nothing has run until the body
 * is accepted.
 *
 * **Running it.** The three members go to the runner's `execute`
 * unchanged, once for each request, with the very `caller` object the
 * host gave. This package never makes, copies or alters a caller, and
 * decides nothing about the document itself. The runner refuses one
 * that is over its limits, isn't valid, holds more than one
 * operation or holds a subscription.
 *
 * The answer's body is the runner's `response`, as JSON: `data` alone
 * for `ok`, `notFound` and `declaredError`, and `errors` alone for
 * any other outcome. So a declared error, `NotFound` included, is in
 * the payload's `errors` with its type name and has no code. Every
 * other outcome has its code in `extensions.code`:
 *
 * | Outcome | Status | Code |
 * | --- | --- | --- |
 * | `badInput` | 400 | `BAD_USER_INPUT` |
 * | `missingScope`, `notAllowed` | 403 | `FORBIDDEN` |
 * | `outdated` | 409 | `CONFLICT` |
 * | `internal` | 500 | `INTERNAL_SERVER_ERROR` |
 *
 * `data` is sent as the runner gave it. An answer without `data` is
 * written here from the runner's `errors`, so that a refusal never
 * grows with what was sent: at most the first 10 errors, and of each
 * only `message`, at most the first 10 of its `locations`, each as
 * `line` and `column`, and `extensions.code`. No `path`, no other
 * member of an error or of its `extensions`, and no other member of
 * the response is sent. A message of more than 500 characters, as
 * JavaScript's `length` counts them, is replaced by `The request was
 * refused. The reason is too long to send.` That goes for a message a
 * handler wrote, too. A shorter one is sent as it is, so it may quote
 * that much of a name or value the caller sent, back to that caller
 * alone. A result that isn't as `ExecuteResult` says for its outcome
 * is a failure, as under "Failures".
 *
 * **The answer's type and status.** Every answer is
 * `application/json`, and no other type is offered. An answer with
 * `data` is a 200, one with a declared error included. An answer with
 * `errors` never is, and has the status this contract gives it. A
 * caller goes by the code and not by the status, which something
 * between the two can also have set.
 *
 * The body of every refusal this package gives itself,
 * `answerGraphqlRefusal`'s included, is one GraphQL error,
 * `{"errors": [{"message": "...", "extensions": {"code": "..."}}]}`,
 * and never repeats anything of the request. Every answer says
 * `charset=utf-8` in its `Content-Type` and has
 * `Cache-Control: no-store`.
 *
 * **Failures.** When this package fails outside `execute`, or
 * `execute` rejects, the answer is a 500 with the code
 * `INTERNAL_SERVER_ERROR` and the message `Unexpected error.`, and
 * nothing more. An answer that had begun is cut off.
 *
 * This package logs nothing. Once its answer is written, or cut off,
 * `handle` rejects with what was thrown, as it was thrown, so the
 * host logs it once in its own form. For something given that isn't a
 * `GraphqlHostDecision`, that is a `TypeError` with a fixed text and
 * nothing of what was given. It adds nothing to what was thrown and
 * wraps it in nothing: no request, header, decision, caller, body or
 * document is put in a rejection. A runner outcome of `internal` is
 * an answer, not a failure, and doesn't reject. A client that goes
 * away isn't a failure and doesn't make it reject. What the runner or
 * the token check finds wrong is theirs to log.
 *
 * @spec(partly: "framework-runtime:requirements.graphql.any-document-with-a-token")
 * Checking the token is the host's. The document's limits, and the
 * roles and scopes its operation needs, are the runner's.
 * @spec(partly: "framework-runtime:requirements.errors.codes-per-surface")
 * The table of codes, and what each outcome is, are the runner's.
 */
export interface GraphqlSurface {
  /**
   * Answers one request, on HTTP/1.1 or HTTP/2, that the host has
   * checked the token of. The host gives it both `request` and
   * `checkContinue` events for the GraphQL path, which it compares
   * itself: this answers whatever it is given. It is safe to call
   * concurrently, and resolves once the request is dealt with. It
   * rejects only after it has dealt with the request itself, so the
   * host has nothing to answer, only to log. The host has to catch
   * it.
   *
   * A request sent on an HTTP/1.1 connection behind another isn't
   * looked at until that one is answered. When its connection closes
   * first, as after a refusal, it is never looked at and nothing of
   * it runs, and this promise never settles. At most 8 wait behind
   * one. A ninth closes the connection unanswered, and its promise
   * resolves. So the host never waits for these promises to know that
   * its calls are done.
   */
  handle(
    req: NodeRequest,
    res: NodeResponse,
    decision: GraphqlHostDecision,
  ): Promise<void>;
}

/**
 * Answers a request that the host's token check gave no caller for,
 * in GraphQL's form. It needs no service set up, so the host uses it
 * at the GraphQL path while GraphQL is off too, and nobody can tell
 * from a refusal whether it is on:
 *
 * | Refusal | Status | Code |
 * | --- | --- | --- |
 * | `unauthenticated` | 401 | `UNAUTHENTICATED` |
 * | `notAllowed` | 403 | `FORBIDDEN` |
 * | `badInput`, `tenantNotNamed` | 400 | `BAD_USER_INPUT` |
 * | `internal` | 500 | `INTERNAL_SERVER_ERROR` |
 *
 * The 401 has `WWW-Authenticate: Bearer` and no other answer has a
 * challenge. The body has the form `GraphqlSurface` gives, with the
 * refusal's message, or `Unexpected error.` for the 500. It is at
 * most 1 KiB: a message that would make it longer is replaced by
 * `A valid bearer token is required.` for the 401, and by `The
 * request was refused.` for the others. No answer lists the tenants
 * or says how many there are.
 *
 * The answer depends on the kind of refusal and its message, and on
 * nothing of the request but whether it is a HEAD, which gets no
 * body. So it is the same whatever the method, `Accept` or
 * `Content-Type`. None of the request's own body is read and no
 * `100 Continue` is sent. Afterwards the connection closes on
 * HTTP/1.1, and the stream ends on HTTP/2. It is safe to call
 * concurrently, and resolves once the request is dealt with. A
 * request behind another waits its turn as with
 * `GraphqlSurface.handle`, its promise included.
 *
 * @throws {TypeError} (by rejecting, with nothing answered) `refusal`
 *   isn't a refusal as `GraphqlSurface` tells one.
 *
 * @spec(partly: "framework-runtime:requirements.graphql.any-document-with-a-token")
 * Checking the token, and using this wherever the host's rules say
 * GraphQL's form applies, are the host's.
 * @spec(partly: "framework-runtime:requirements.errors.codes-per-surface")
 * The table of codes is the runner's.
 */
export declare function answerGraphqlRefusal(
  req: NodeRequest,
  res: NodeResponse,
  refusal: Refused | TenantNotNamed | CheckFailed,
): Promise<void>;
