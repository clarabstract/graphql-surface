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
  authenticate: tokenCheck.authenticate,   // from createTokenCheck
  mode: settings.mode,                     // the service's one mode: exactly 'development' runs any document
  registeredDocuments: { 'whoami-v1': '{ whoami { userId } }' }, // ID -> document text
  maxRequestBodySize: 1024 * 1024,         // the default
  logger,                                  // { error, warn }; console by default
});

// In the host's router:
if (path === graphql.path) return graphql.handle(req, res);
// And on the server, so that Node doesn't answer `Expect: 100-continue` itself:
server.on('checkContinue', route);   // route ends up in graphql.handle for /graphql
```

`mode` is the same value the host gives the token check. Exactly
`'development'` runs any document; anything else, `'test'` and a missing or
misspelt value included, runs registered documents only. Nothing reads
`NODE_ENV`.

`createGraphqlSurface` throws a `TypeError` naming every problem when the
options can't be served, in every mode. Each registered document is checked by
the runner's own `runner.documentProblems` (it doesn't parse, isn't valid
against the schema, or isn't exactly one operation: a document that names more
than one root field, aliases of one field included, refuses to start), and the
surface adds one more rule: no introspection. Each problem line names the
document's ID. A runner without a `documentProblems` function is refused.

## Exports

| Name | What it is |
| --- | --- |
| `createGraphqlSurface(options)` | Returns `{ path: '/graphql', handle(req, res) }` |
| `GRAPHQL_PATH` | `'/graphql'` |
| `DEFAULT_MAX_REQUEST_BODY_SIZE` | `1048576` |
| `closeConnectionAfterAnswer(req)` | Marks the connection as closing after the answer now being written, and starts the bounded discard (below). For a host's own refusals |
| `takeRequestInTurn(req, res, handle)` | Runs `handle` only once the request's turn on its connection comes, and never once the connection is closing |
| `connectionIsClosing(socket)` | Whether `closeConnectionAfterAnswer` was called for the connection. A host's `clientError` listener uses it to drop such a connection without logging |
| `DISCARD_MAX_BYTES`, `DISCARD_MAX_MS` | `1048576` and `1000`: the bounded discard's limits |
| `MAX_WAITING_REQUESTS` | `8`: the most requests that may wait on a connection behind one not yet answered |
| `assertConnectionInternals()` | Throws if this Node lacks what the connection handling relies on (below). `createGraphqlSurface` calls it; a host that uses the connection functions without the surface should too |
| `logAuthenticateFailure(logger, error, authorization, context?)` | Logs a token check that threw, the way the surface does (below). For a host's own token checks |
| `ISSUER_KEYS_LOG_INTERVAL_MS` | `30000` |
| `GraphqlSurfaceOptions`, `GraphqlSurface`, `Authenticate`, `Mode`, `Runner` | Types |

## The request

Only one form is served: `POST /graphql` with `Content-Type: application/json`,
answered as `application/json` or `application/graphql-response+json`.
An `Accept` header counts only for the forms it names (or covers with
`application/*` or `*/*`) at a `q` above 0.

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
| No valid token (`authenticate` says `unauthenticated`) | 401, `WWW-Authenticate: Bearer` | `UNAUTHENTICATED` |
| `authenticate` says `badInput` (e.g. no tenant chosen) | 400 | `BAD_USER_INPUT` |
| `authenticate` says `notAllowed` (tenant not in the token) | 403 | `PERMISSION_DENIED` |
| `authenticate` rejects, or returns something else | 500, masked | `INTERNAL_SERVER_ERROR` |
| A method other than POST, a GET naming a registered query included | 405, `Allow: POST` | `BAD_USER_INPUT` |
| A body that isn't `application/json` (multipart included) | 415 | `BAD_USER_INPUT` |
| An `Accept` that excludes both answer forms (no JSON type, or `q=0`) | 406 | `BAD_USER_INPUT` |
| A body over the limit, stated or chunked | 413 | `BAD_USER_INPUT` |
| Outside development: a `query`, or an ID and a `query` | 400 | `BAD_USER_INPUT` |
| An unknown ID | 404 | `NOT_FOUND` |
| Not JSON, a batch, a syntax error, an invalid document, a wrong or missing operation name | 400 | `BAD_USER_INPUT` |
| A document that ran | 200 | whatever `runner.execute` returned |

These three request-form refusals are for a caller with a valid token; without
one, every request gets the 401 above whatever its method, type or `Accept`.
The operation never runs.

The first eight rows (and 413 for a stated length) are answered before any
of the body is read; a chunked body over the limit is refused as soon as it
crosses it. All of them carry `Connection: close`. The message of an
`authenticate` refusal is its `message`. The `Host` header plays no part: a
malformed one (`a b`, `[`) is served like any other request, never answered
with a 500 or a stack trace.

**The connection after a refusal.** Closing a socket with unread bytes resets
the connection, and the client often loses the answer. So after any closing
answer the surface sends its FIN and then discards whatever the client keeps
sending for at most `DISCARD_MAX_MS` (1 s) and `DISCARD_MAX_BYTES` (1 MiB),
then closes (`src/connection.ts`). From the moment the refusal is decided,
Node's HTTP parser is taken off the socket (its `data` listener is removed,
as Node itself does for an upgrade): what arrives is counted and thrown away
as raw bytes, one callback per socket read of up to 64 KiB, never framed as
requests or chunks. So pipelined requests or a body in 1-byte chunks cost
after a refusal what the same bytes cost as one blob. The second is checked
on every read as well as by a timer. Reading is paused a few socket reads
short of the byte limit, so the most read in the tests was within 1 MiB. In
the tests, 30 of 30 clients sending a body of 2000 bytes, 1 MiB + 1 or 8 MiB
at once got their 401, and 30 of 30 got their 413, on a connection's first
request and on a later one. A client that waits for the answer before
sending its body reads nothing more.

**Pipelining.** A request sent on the same connection behind another, in the
same packet or later, is handed to the surface only once the answer before it
is written, and never once that answer closed the connection. So a write
pipelined behind a refusal never runs, and requests that aren't refused are
answered in order. At most `MAX_WAITING_REQUESTS` (8) may wait behind one
not yet answered, such as one whose token check is still running; one more
drops the connection at once, unanswered. Waiting requests are kept in one
list per connection with one `close` listener, so a connection's close costs
the same however many requests came on it.

What one connection can still make Node parse: the socket read under way
when a refusal is decided, or when the ninth request starts waiting, is
parsed to its end by Node's parser in C++ before JavaScript gets it back (up
to 64 KiB: about 2,300 minimal pipelined requests, each a request and
response object that the surface drops at once). Nothing after that read.
Before the token check answers, a body is read only until the request's
stream buffer (16 KiB) is full, then Node stops reading the socket.

**Token check failures in the log.** `authenticate` rejecting is a 500, and
is logged at error with its cause. One case is different: a token naming a
trusted issuer and a key the issuer hasn't published, inside the token
check's 30-second refetch limit, or while the issuer can't be reached
(jwt-tenant-auth's `IssuerKeysUnavailableError`, told by its `name`). Anyone
can forge such a token, so it is logged at warn, with the issuer the token
names and the error's message, no stack or cause, and at most once per
issuer every 30 seconds; the next line counts the ones left out
(`suppressed`). The answer is still the masked 500. No part of the token is
logged.

**`Expect: 100-continue`.** The surface sends `100 Continue` itself, and only
to a request that passed the token check and the header checks (method,
content type, stated length); a refused request gets its answer and no 100,
and none of its body is read. This needs the server's `checkContinue` event
routed to `handle`; with no listener, Node sends 100 before anything is
checked.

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
  parses and validates, and the runner runs. Subscriptions aren't served.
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
- `handle` answers 404 with `Connection: close` for any path but `/graphql`,
  without calling Yoga. The host's router never sends it one.
- **The Host header** is replaced with `localhost` before Yoga sees the
  request, since Yoga builds a URL from it and throws on a malformed one.

Not here, by design: the HTTP server itself and Node's `requestTimeout`,
which is what bounds a client with a valid token that sends its body slowly
(the host owns both). The connection handling relies on three things Node
doesn't document: that it calls the socket's `destroySoon` once an answer
with `Connection: close` is written (the discard replaces it), that
`res._sent100` says whether it sent `100 Continue` itself, and that it feeds
its HTTP parser through the socket's `data` listener once anything else
listens for `data`. `createGraphqlSurface` throws at once if `destroySoon`
isn't a function or `_sent100` isn't a boolean
(`assertConnectionInternals`), and `test/http/node-internals.test.ts` pins
all three on a plain Node server, so a Node release that changes one fails
there rather than silently turning the discard off. Checked on Node 26.13.

## Tests

```
npm install
npm test        # checks the sibling copies, builds, type-checks, runs every test
npm run test:unit
```

The tests serve a small schema through the real `createCommandRunner`, over a
stand-in for postgres.js (`test/fixtures/service.ts`), so no database runs.
The stand-in answers pg-tenant-guard's server version query, and its opening
and closing queries, as a clean PostgreSQL 18 connection would, so it has to
follow changes to them. `test/http/flood.test.ts` measures what one
connection without a token costs (requests framed, event-loop delay, how long
the connection lives); its bounds are generous, since the defect it guards
against cost seconds.
One file uses jwt-tenant-auth's real token check against its local issuer.

The siblings are installed as copies, not symlinks (`install-links=true` in
`.npmrc`), so Yoga and the runner share one copy of `graphql`. npm doesn't
refresh a copy when only its files change, so after rebuilding
`pg-tenant-guard`, `graphql-command-runner` or `jwt-tenant-auth`, run
`npm run refresh-siblings`. `npm test` refuses to run against stale copies.

## Design notes

In the ideas vault (`C:\agents\ideas`):

- `framework/how-it-works/surfaces.md`: "GraphQL server", "One execution path", "Error codes"
- `framework/how-it-works/auth.md`: "One function, each adapter's own hook"

Spike results it builds on: `C:\agents\solutions\framework-runtime\SPIKES.md`,
"Reject before parsing" and "The limits". The plan is
`C:\agents\solutions\framework-runtime\spec\solution-spec.yaml`, component
`graphql-surface`.
