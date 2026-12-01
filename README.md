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
token before any of the body is read, runs only registered documents in
production, limits the request body, and hands every document to
[graphql-command-runner](../graphql-command-runner)'s `execute`. It verifies
no tokens itself: the token check comes from
[jwt-tenant-auth](../jwt-tenant-auth).

## Usage

```ts
import { createGraphqlSurface } from 'graphql-surface';

const graphql = createGraphqlSurface({
  runner,                                  // from createCommandRunner
  authenticate: tokenCheck.authenticate,   // from createTokenCheck
  mode: 'production',                      // the default; or 'development'
  registeredDocuments: { 'whoami-v1': '{ whoami { userId } }' }, // ID -> document text
  maxRequestBodySize: 1024 * 1024,         // the default
  logger,                                  // { error, warn }; console by default
});

// In the host's router:
if (path === graphql.path) return graphql.handle(req, res);
```

`createGraphqlSurface` throws a `TypeError` naming every problem when the
options can't be served, including a registered document that doesn't parse,
isn't valid against the runner's schema, or uses introspection.

## Exports

| Name | What it is |
| --- | --- |
| `createGraphqlSurface(options)` | Returns `{ path: '/graphql', handle(req, res) }` |
| `GRAPHQL_PATH` | `'/graphql'` |
| `DEFAULT_MAX_REQUEST_BODY_SIZE` | `1048576` |
| `GraphqlSurfaceOptions`, `GraphqlSurface`, `Authenticate`, `Mode`, `Runner` | Types |

## The request

Only one form is served: `POST /graphql` with `Content-Type: application/json`,
answered as `application/json` or `application/graphql-response+json`.

In **production** a request names a registered document by its ID, in the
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
| A method other than POST | 405, `Allow: POST` | `BAD_USER_INPUT` |
| A body that isn't `application/json` (multipart included) | 415 | `BAD_USER_INPUT` |
| An `Accept` with no JSON type | 406 | `BAD_USER_INPUT` |
| A body over the limit, stated or chunked | 413 | `BAD_USER_INPUT` |
| Production: a `query`, or an ID and a `query` | 400 | `BAD_USER_INPUT` |
| An unknown ID | 404 | `NOT_FOUND` |
| Not JSON, a batch, a syntax error, an invalid document | 400 | `BAD_USER_INPUT` |
| A document that ran | 200 | whatever `runner.execute` returned |

The first eight rows (and 413 for a stated length) are answered before any
of the body is read; a chunked body over the limit is refused as soon as it
crosses it. All of them carry `Connection: close`, so Node closes the socket
instead of reading the rest. The message of an `authenticate` refusal is its `message`. Every error
the surface sends carries one of the outcome table's GraphQL codes and no
other extension; anything else is masked as `Unexpected error.` and logged.

## How

- **The token check** is a Yoga plugin's `onRequest`, which runs before Yoga
  reads the body. The plugin moves that hook to the front of every plugin's
  `onRequest` list (the way Yoga's own config plugin does), because Yoga's
  built-in health check otherwise answers any URL ending in `/health`, such as
  `/graphql?x=/health`, before user plugins run. The caller goes on the
  request's own server context under a module-private symbol.
- **One execution path:** a plugin replaces Yoga's executor with
  `runner.execute({ document, variables, operationName, caller })`, so Yoga
  parses and validates, and the runner runs. Subscriptions aren't served.
- **Registered documents** use
  [`@graphql-yoga/plugin-persisted-operations`](https://the-guild.dev/graphql/yoga-server/docs/features/persisted-operations)
  4.1.1, looked up in a `Map` (so `constructor` and the like are unknown
  IDs), with its errors given the table's codes. Production also adds
  graphql-js's `NoSchemaIntrospectionCustomRule` to validation.
- **Body limit:** 1 MiB by default. A stated length over it gets 413 before
  any body is read; a chunked body gets 413 once it crosses it; exactly the
  limit is accepted. This replaces Yoga's own limiter, which drops the
  connection without an answer on a chunked body (see
  `src/body-limit-plugin.ts`).
- **Off:** GraphiQL, the landing page, CORS, batching, multipart, Yoga's
  request ID header and its own body limit. Error masking is on in both modes,
  with `isDev: false` given explicitly (left out, Yoga reads `NODE_ENV`).
- `handle` answers 404 with `Connection: close` for any path but `/graphql`,
  without calling Yoga.

Not here, by design: Node's `requestTimeout` and the HTTP server itself
(the host owns them), and any `Expect: 100-continue` handling (Node answers
`100 Continue` itself unless the server listens for `checkContinue`).

## Tests

```
npm install
npm test        # checks the sibling copies, builds, type-checks, runs every test
npm run test:unit
```

The tests serve a small schema through the real `createCommandRunner`, over a
stand-in for postgres.js (`test/fixtures/service.ts`), so no database runs.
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
