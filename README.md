# graphql-surface

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in one unattended session from a brief; no human has read the code. It has
> tests through real HTTP and raw sockets, but treat it as unaudited: this is
> where the token check is enforced for GraphQL, so a fault here exposes the
> request parsers and every operation. Details in
> [AI-DECLARATION.md](AI-DECLARATION.md).

The GraphQL endpoint of a service, on
[GraphQL Yoga 6](https://the-guild.dev/graphql/yoga-server). It checks the
token before any of the body is read, runs only registered documents unless
the service runs in development mode, limits the request body, and hands every document to
[graphql-command-runner](../graphql-command-runner)'s `execute`. It verifies
no tokens itself: the token check comes from
[jwt-tenant-auth](../jwt-tenant-auth).

## Usage

```ts
import { createGraphqlSurface } from 'graphql-surface';

const graphql = createGraphqlSurface({
  runner,                                  // from createCommandRunner
  tokenCheck,                              // from createTokenCheck
  mode: settings.mode,                     // the service's one mode: exactly 'development' runs any document
  registeredDocuments: { 'whoami-v1': '{ whoami { userId } }' }, // ID -> document text
  maxRequestBodySize: 1024 * 1024,         // the default
  logger,                                  // { error, warn }; console by default; one that throws is ignored
});

// In the host's router:
if (path === graphql.path) return graphql.handle(req, res);   // that exact path only
// And on the server, so that Node doesn't answer `Expect: 100-continue` itself:
server.on('checkContinue', route);   // route ends up in graphql.handle for /graphql
```

`mode` is the same value the host gives the token check. Exactly
`'development'` runs any document; anything else, `'test'` and a missing or
misspelt value included, runs registered documents only. Nothing reads
`NODE_ENV`.

`createGraphqlSurface` throws a `TypeError` naming every problem when the
options can't be served, in every mode. Each registered document must parse
within the runner's token limit, be valid against the schema the runner serves
(`runner.service.schema`), hold exactly one operation selecting exactly one
root field (aliases and fragments counted), and use no introspection. Each
problem line names the document's ID. The runner's finer rules (reading past
a link, one field under two response keys) are checked by `execute` on every
run, and up front by `createCommandRunner` for the documents a service
registers with it: give the runner the same texts as its `documents`, so a
document that breaks one refuses to start there.

A link from one entity to another gives only the linked entity's ID here, as
on every other surface: `book { shelf { id } }` runs, and `book { shelf {
name } }` is refused, whatever the handler returned for the shelf: it is
answered `BAD_USER_INPUT`, naming the link and the field, and nothing runs. The rule and its exact terms are the runner's (see its
README, "A link gives only the ID"). Returning linked entities on request
(expansion) is not built.

A document may hold at most 10,000 tokens (the runner's
`DOCUMENT_LIMITS.maxTokens`). Yoga parses and validates before the runner is
called, so the surface applies the token limit there: a longer document
stops being parsed, and one nested so deeply that parsing or validating it
runs out of stack is refused, both as `BAD_USER_INPUT` with 400 and no log
line. Any other document over `DOCUMENT_LIMITS`, such as one nested past
`maxDepth`, is refused by the runner, as `BAD_USER_INPUT` with 200. A
registered document over the token limit refuses to start.

## Exports

| Name | What it is |
| --- | --- |
| `createGraphqlSurface(options)` | Returns `{ path: '/graphql', handle(req, res) }` |
| `GRAPHQL_PATH` | `'/graphql'` |
| `GraphqlSurfaceOptions`, `GraphqlSurface`, `SurfaceTokenCheck` (the `authenticate` of jwt-tenant-auth's `TokenCheck`), `Logger` (its `FailureLogger`), `Mode`, `Runner` (`service` and `execute` of the runner) | Types |

The connection handling below (closing after a refusal, taking pipelined
requests in turn) is [node-http-refusal](../node-http-refusal)'s, and the
logging of a token check that throws is jwt-tenant-auth's
`callerOrRefusal`; a host imports them from there.

## The request

Only one form is served: `POST /graphql` with `Content-Type: application/json`
in UTF-8 (a `charset` other than UTF-8 is refused with 415), answered as
`application/json` or `application/graphql-response+json`. The
`Content-Type` and `Accept` rules are node-http-refusal's `utf8MediaType` and
`answerMediaType`, the same as on REST and JSON-RPC: for each answer form,
the most specific range that covers it must have a `q` above 0. The answer
takes the first form the `Accept` header lets through, `application/json`
first, so `Accept: application/json;q=0, */*` is answered as
`application/graphql-response+json` (Yoga alone would weigh no `q` and
answer JSON).

Outside **development** a request names a registered document by its ID, in the
persisted-operations plugin's format, and sends no `query`:

```json
{
  "extensions": { "persistedQuery": { "version": 1, "sha256Hash": "whoami-v1" } },
  "variables": {},
  "operationName": "Optional"
}
```

`sha256Hash` holds the ID exactly as it is keyed in `registeredDocuments`;
nothing checks that it is a hash. In **development** a `query` runs too, and
so does a registered ID. In both modes a request with both is refused.

## What it answers

| Request | Status | `extensions.code` |
| --- | --- | --- |
| No valid token (the token check says `unauthenticated`) | 401, `WWW-Authenticate: Bearer` | `UNAUTHENTICATED` |
| The token check says `tenantNotNamed` (no `Tenant-Id`, no default, and the token lists several, or one left after a tenant listed twice was dropped) | 400 | `BAD_USER_INPUT` |
| The token check says `badInput` (a malformed `Tenant-Id`) | 400 | `BAD_USER_INPUT` |
| The token check says `notAllowed` (no tenant, or not the one named) | 403 | `FORBIDDEN` |
| The token check rejects, or returns something else | 500, masked | `INTERNAL_SERVER_ERROR` |
| A method other than POST, a GET naming a registered query included | 405, `Allow: POST` | `BAD_USER_INPUT` |
| A body that isn't `application/json` in UTF-8 (multipart included) | 415 | `BAD_USER_INPUT` |
| A compressed body (a `Content-Encoding` other than `identity`, or a `Transfer-Encoding` other than `chunked`) | 415 | `BAD_USER_INPUT` |
| An `Accept` that rules out both answer forms (no range covers either at a `q` above 0) | 406 | `BAD_USER_INPUT` |
| A body over the limit, stated or chunked | 413 | `BAD_USER_INPUT` |
| Outside development: a `query`, or an ID and a `query` | 400 | `BAD_USER_INPUT` |
| An unknown ID | 400 | `BAD_USER_INPUT` |
| Not JSON, a batch, a syntax error, an invalid document, a wrong or missing operation name | 400 | `BAD_USER_INPUT` |
| A document that ran | 200 | the runner's `response`: no error for `ok`, `notFound` and `declaredError`, else its outcome's code (a missing scope or role is `FORBIDDEN`) |

These three request-form refusals are for a caller with a valid token; without
one, every request gets the 401 above whatever its method, type or `Accept`.
The operation never runs.

The first eight rows (and 413 for a stated length) are answered before any
of the body is read; a chunked body over the limit is refused as soon as it
crosses it. All of them carry `Connection: close`. The message of a token
check refusal is its `message`. A GraphQL request names its tenant only in
the `Tenant-Id` header, so `tenantNotNamed` is answered at once: the surface
never picks one of the token's tenants, even when only one is left, and
doesn't send the list. A token check refusal's body is at most 1 KiB: a message that would make
it longer is replaced with a fixed one for its outcome. Nothing here
decompresses a body, so the body limit always counts the bytes that are
parsed; a compressed body is refused after the token check. The `Host` header plays no part: a
malformed one (`a b`, `[`) is served like any other request, never answered
with a 500 or a stack trace.

**The connection after a refusal.** Every answer with `Connection: close` is
the last on its connection: once it is flushed to the operating system the
surface destroys the socket (`src/connection.ts`), and nothing more is read.
A client that sends more than a few tens of KiB of body at once with a missing
or expired token, or a body over the limit, will usually see a connection reset
and not the 401 or 413. A client that sends `Expect: 100-continue` and states
its Content-Length (or is refused for its token), or a small body, gets the
answer. A chunked body that passes the limit mid-stream still has its
connection closed, and the client may see a reset.

**Over HTTP/2.** `service-surfaces-host` can serve this surface from two
ports in one process, HTTP/1.1 on one and HTTP/2 (cleartext, by prior
knowledge) on the other, with the same surface behind both; it takes Node's
HTTP/2 compatibility request and response unchanged. The answers are the
same, with one difference: where an HTTP/1.1 refusal carries `Connection:
close` and ends the connection, an HTTP/2 refusal ends only its own stream
(a reset after the answer), keeps the session for its other calls, and
carries no `Connection` header, which HTTP/2 forbids. An HTTP/2 session
carries many callers' calls at once, so closing it for one refusal would cut
off the others; [node-http-refusal's README](../node-http-refusal/README.md)
has the reasoning. None of a body is read before the token check on either;
after an HTTP/2 refusal, Yoga's server library may still read and drop what
had already arrived (at most a flow-control window, 64 KiB) before the reset
lands. Pipelining doesn't exist on HTTP/2: every stream runs at once. The
timeouts and limits there (a call still open after `requestTimeoutSeconds`
is ended, an idle session is closed, 100 streams a session) are the host's.

*Not verified:* a platform's HTTP/2-only mode (Cloud Run's end-to-end
HTTP/2; nothing was deployed), and clients other than Node's `http2`.

**Pipelining.** A request sent on the same connection behind another is
handed to the surface only once the answer before it is written, and never
after an answer that closes the connection. So a write pipelined behind a
refusal never runs, and requests that aren't refused are answered in order.
At most node-http-refusal's `MAX_WAITING_REQUESTS` (8) may wait behind one not yet answered, such
as one whose token check is still running; one more drops the connection at
once, unanswered. What one connection can still make Node parse is the
socket read under way at that moment (up to 64 KiB: about 2,300 minimal
requests, which Node's parser frames in C++ before JavaScript runs again).
Before the token check answers, a body is read only until the request's
stream buffer (16 KiB) is full.

**Token check failures in the log.** The token check rejecting is a 500, and
is logged by jwt-tenant-auth's `callerOrRefusal`: at error with its cause. jwt-tenant-auth's
`IssuerKeysUnavailableError` (told by its `name`) is different: anyone can
cause it with a forged token naming a trusted issuer, so it is logged at
warn with the error's message (which names the key URL) and no stack or
cause, at most once every 30 seconds per process; the next line counts the
ones left out (`suppressed`). The answer is still the masked 500.
**`Expect: 100-continue`.** The surface sends `100 Continue` itself, and only
to a request that passed the token check and the header checks (method,
content type, stated length); a refused request gets its answer and no 100,
and none of its body is read. This needs the server's `checkContinue` event
routed to `handle`; with no listener, Node sends 100 before anything is
checked (and the surface would send a second).

**Error codes.** Every error the surface sends carries one of the outcome
table's GraphQL codes and nothing else: no other extension, no HTTP status or
header the surface didn't set itself, and no top-level `extensions` on the
result. Before execution, Yoga's own request codes (`BAD_REQUEST`,
`GRAPHQL_PARSE_FAILED`, `GRAPHQL_VALIDATION_FAILED`,
`OPERATION_RESOLUTION_FAILURE`, `REQUEST_ENTITY_TOO_LARGE`) and graphql-js's
code-less syntax and validation errors are `BAD_USER_INPUT`. After execution
only the table's codes pass. Anything else is masked as `Unexpected error.`
and logged. A logger that throws is ignored rather than failing the request.

## How

- **The token check** is a Yoga plugin's `onRequest`, which runs before Yoga
  reads the body. The plugin moves that hook to the front of every plugin's
  `onRequest` list (the way Yoga's own config plugin does), so no built-in
  hook answers first. The caller goes on the request's own server context
  under a module-private symbol.
- **No health check:** Yoga always installs one, which answers 200 to any URL
  ending in `/health` (`/graphql?x=/health` included) and skips every later
  check. A plugin takes it out of Yoga's plugin list, and the surface refuses
  to start if it can't find it, so a Yoga upgrade that changes it fails
  loudly. The host owns liveness.
- **One execution path:** a plugin replaces Yoga's executor with
  `runner.execute({ document, variables, operationName, caller })`, so Yoga
  parses and validates against `runner.service.schema`, and the runner runs.
  `document` is the text the request sent (for a registered document, the
  registered text), and the answer is the runner's `response`. Subscriptions
  aren't served.
- **Registered documents** use
  [`@graphql-yoga/plugin-persisted-operations`](https://the-guild.dev/graphql/yoga-server/docs/features/persisted-operations)
  4.1.1, looked up in a `Map` (so `constructor` and the like are unknown
  IDs), with its errors given the table's codes. Outside development it also adds
  graphql-js's `NoSchemaIntrospectionCustomRule` to validation.
- **Body limit:** 1 MiB by default. A stated length over it gets 413 before
  any body is read; a chunked body gets 413 once it crosses it; exactly the
  limit is accepted. A client that goes away mid-body ends only its own
  request. This replaces Yoga's own limiter, which drops the
  connection without an answer on a chunked body (see
  `src/body-limit-plugin.ts`).
- **Off:** GraphiQL, the landing page, CORS, batching, multipart, Yoga's
  request ID header and its own body limit. Error masking is on in both modes,
  with `isDev: false` given explicitly (left out, Yoga reads `NODE_ENV`).
- `handle` doesn't look at the path: it serves any request it is given, so a
  router must send it `/graphql` only, as the host's does (Yoga's own
  endpoint match is looser). The JSON-RPC and MCP surfaces work the same way.
- **The Host header** is replaced with `localhost` before Yoga sees the
  request, since Yoga builds a URL from it and throws on a malformed one.

Not here, by design: the HTTP server itself and Node's `requestTimeout`,
which is what bounds a client with a valid token that sends its body slowly
(the host owns both).
## Tests

```
npm install
npm test        # checks the sibling copies, builds, type-checks, runs every test
npm run test:unit
```

The tests serve a small schema through the real `createCommandRunner`, over a
stand-in for postgres.js (`test/fixtures/service.ts`), so no database runs.
The stand-in answers pg-tenant-guard's wall check, server version query, and
its opening and closing queries, as a clean PostgreSQL 18 connection would,
telling them apart by the names they hold, so it has to follow changes to
them. `test/http/flood.test.ts` measures what one
connection without a token costs (requests framed, event-loop delay, how long
the connection lives).
One file uses jwt-tenant-auth's real token check against its local issuer.

The siblings are installed as copies, not symlinks (`install-links=true` in
`.npmrc`), so Yoga and the runner share one copy of `graphql`. npm doesn't
refresh a copy when only its files change, so after rebuilding
`pg-tenant-guard`, `graphql-command-runner` or `jwt-tenant-auth`, run
`npm run refresh-siblings`. `npm test` refuses to run against stale copies.
