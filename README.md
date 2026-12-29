# graphql-surface

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in unattended sessions. The owner approved the contract,
> [spec/api.d.ts](spec/api.d.ts); no human has read the code. It has tests
> through real HTTP and raw sockets, but treat it as unaudited: this is where
> it is decided whether a GraphQL request may run. Details in
> [AI-DECLARATION.md](AI-DECLARATION.md).

The GraphQL endpoint of a service. It takes one document in each JSON POST,
hands it to [graphql-command-runner](../graphql-command-runner)'s `execute`
with the caller the host gives, and answers with what comes back. It checks no
token and never sees one: the host does that with
[jwt-tenant-auth](../jwt-tenant-auth) and hands over what it found. Any
document runs, introspection included, in every mode; its limits, roles and
scopes are the runner's.

[spec/api.d.ts](spec/api.d.ts) is the full contract: every status and code,
what is refused in which order, how connections end, and what is never sent.
What follows is what you need to mount it.

## Usage

`runner`, `tokenCheck`, `logger` and `graphqlIsOn` are the host's own.

```ts
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { answerGraphqlRefusal, createGraphqlSurface } from 'graphql-surface';
import { callerOrRefusal } from 'jwt-tenant-auth';
import { answerAndClose, headersOf, requestPath } from 'node-http-refusal';

const graphql = graphqlIsOn ? createGraphqlSurface({ runner }) : undefined; // maxRequestBodySize: 1 MiB by default

async function route(req: IncomingMessage, res: ServerResponse) {
  if (requestPath(req.url) !== '/graphql') return answerAndClose(req, res, 404);
  const decision = await callerOrRefusal(() => tokenCheck.authenticate(headersOf(req)), logger);
  // The same refusal whether GraphQL is on or off.
  if (!decision.ok) return answerGraphqlRefusal(req, res, decision);
  if (!graphql) return answerAndClose(req, res, 404);
  return graphql.handle(req, res, decision);
}

const listener = (req: IncomingMessage, res: ServerResponse) => {
  route(req, res).catch((error: unknown) => logger.error('GraphQL failed', { error }));
};
createServer(listener).on('checkContinue', listener).listen(8080);
```

- **Route `checkContinue` too.** Without a listener for it, Node sends
  `100 Continue` before anything is checked.
- **Catch what `handle` rejects with, and log it.** The request has been
  answered by then. This package logs nothing itself.
- **Don't wait for these promises to settle** before closing down. One for a
  request whose connection closed before its turn never does.
- The path, timeouts, HTTP/2 stream limits and the server itself are the
  host's. A client that sends its body slowly is bounded only by the host's
  `requestTimeout`.
- A client still sending its body when it is refused may see a reset instead
  of the answer, since none of the rest is read.

## Tests

```
npm install
npm test        # checks the sibling copies, builds, type-checks, runs every test
```

The tests use real sockets on both HTTP versions, with a runner that gives
whatever a test needs. `test/service.test.ts` has the real command runner and
the real token check, over a stand-in for postgres.js, so no database runs.
The stand-in (`test/fixtures/service.ts`) tells the runner's and
pg-tenant-guard's own queries apart by the names they hold, so it has to
follow changes to them.

The siblings are installed as copies, not symlinks (`install-links=true` in
`.npmrc`). npm doesn't refresh a copy when only its files change, so after
rebuilding a sibling run `npm run refresh-siblings`. `npm test` refuses to run
against stale copies.
