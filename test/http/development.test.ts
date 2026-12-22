import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { BOOK_ID, SERVICE_NAME, SHELF_ID, calls, createRunner, newWire } from '../fixtures/service.ts';
import { chunk, post, rawRequest, requestHead, serveSurface, testAuthenticate, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';
import { uuidOf, wireOf } from '../support/ids.ts';

const WHOAMI = '{ whoami { userId roles } }';
const ECHO = 'query Echo($text: String!) { echo(text: $text) }';

describe('development mode over HTTP', () => {
  let http_: Listening;
  const logger = memoryLogger();
  const auth = testAuthenticate(SERVICE_NAME);

  before(async () => {
    http_ = await serveSurface({ runner: await createRunner(), tokenCheck: auth.tokenCheck, mode: 'development', logger });
  });
  after(async () => {
    await http_.close();
  });

  describe('the token check', () => {
    it('answers 401 with WWW-Authenticate: Bearer and Connection: close, in GraphQL form, and runs nothing', async () => {
      const before = calls.length;
      const { status, headers, body } = await post(http_.url, undefined, { query: WHOAMI });
      assert.equal(status, 401);
      assert.equal(headers.get('www-authenticate'), 'Bearer');
      assert.equal(headers.get('connection'), 'close');
      assert.deepEqual(body, { errors: [{ message: 'A valid bearer token is required.', extensions: { code: 'UNAUTHENTICATED' } }] });
      assert.equal(calls.length, before);
    });

    it('answers tenantNotNamed with 400 and BAD_USER_INPUT, and its message, never picking a tenant or listing them', async () => {
      for (const token of ['two-tenants', 'one-left']) {
        const before = calls.length;
        const { status, headers, body } = await post(http_.url, token, { query: WHOAMI });
        assert.equal(status, 400, token);
        assert.equal(headers.get('connection'), 'close');
        assert.equal(headers.get('www-authenticate'), null);
        assert.deepEqual(body, { errors: [{ message: 'Name the tenant with Tenant-Id.', extensions: { code: 'BAD_USER_INPUT' } }] }, token);
        assert.equal(calls.length, before, `${token}: nothing ran`);
      }
    });

    it('answers a badInput refusal with 400 and BAD_USER_INPUT, and its message', async () => {
      const { status, headers, body } = await post(http_.url, 'bad-tenant-header', { query: WHOAMI });
      assert.equal(status, 400);
      assert.equal(headers.get('connection'), 'close');
      assert.deepEqual(body, { errors: [{ message: 'Tenant-Id does not hold a tenant ID.', extensions: { code: 'BAD_USER_INPUT' } }] });
    });

    it('answers a notAllowed refusal with 403 and FORBIDDEN, and its message', async () => {
      const { status, headers, body } = await post(http_.url, 'other-tenant', { query: WHOAMI });
      assert.equal(status, 403);
      assert.equal(headers.get('connection'), 'close');
      assert.deepEqual(body, { errors: [{ message: 'The token does not list that tenant.', extensions: { code: 'FORBIDDEN' } }] });
    });

    it('answers 500, masked, with Connection: close, when authenticate rejects, and logs the cause', async () => {
      const { status, headers, body } = await post(http_.url, 'throws', { query: WHOAMI });
      assert.equal(status, 500);
      assert.equal(headers.get('connection'), 'close');
      assert.deepEqual(body, { errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
      assert.ok(logger.entries.some((e) => e.message === 'authenticate failed' && JSON.stringify(e.details).includes('issuer keys unavailable')));
    });

    it('answers 500 to every token whose issuer keys are unavailable, logging it once at warn without a stack', async () => {
      const before = logger.entries.length;
      for (let i = 0; i < 5; i++) {
        const { status, body } = await post(http_.url, 'keys-unavailable', { query: WHOAMI });
        assert.equal(status, 500);
        assert.deepEqual(body, { errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
      }
      const lines = logger.entries.slice(before);
      assert.equal(lines.length, 1, JSON.stringify(lines));
      assert.equal(lines[0]!.level, 'warn');
      assert.doesNotMatch(JSON.stringify(lines[0]!.details), /stack|\bat \S+ \(/);
    });

    it('answers 500, masked, when authenticate returns something that is neither a caller nor a refusal', async () => {
      const { status, body } = await post(http_.url, 'garbage-result', { query: WHOAMI });
      assert.equal(status, 500);
      assert.equal(body.errors[0].extensions.code, 'INTERNAL_SERVER_ERROR');
    });

    it('keeps every token check refusal’s body within 1 KiB, whatever its message', async () => {
      const short = await post(http_.url, undefined, { query: WHOAMI });
      const cases = [
        ['long-message', 401, 'UNAUTHENTICATED', 'A valid bearer token is required.'],
        ['long-tenant-message', 400, 'BAD_USER_INPUT', 'The request names its tenant badly, or names none.'],
      ] as const;
      for (const [token, status, code, message] of cases) {
        const response = await fetch(`${http_.url}/graphql`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ query: WHOAMI }),
        });
        const text = await response.text();
        assert.equal(response.status, status, token);
        assert.ok(Buffer.byteLength(text) <= 1024, `${token}: ${Buffer.byteLength(text)} bytes`);
        assert.deepEqual(JSON.parse(text), { errors: [{ message, extensions: { code } }] }, token);
      }
      // A message that fits is kept as the token check wrote it.
      assert.equal(short.body.errors[0].message, 'A valid bearer token is required.');
    });

    it('refuses a compressed body with 415 after the token check, and runs nothing', async () => {
      const { gzipSync } = await import('node:zlib');
      const before = calls.length;
      for (const encoding of ['gzip', 'deflate', 'br', 'GZIP', 'gzip, identity']) {
        const send = (token?: string) =>
          fetch(`${http_.url}/graphql`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'content-encoding': encoding, ...(token ? { authorization: `Bearer ${token}` } : {}) },
            body: gzipSync(JSON.stringify({ query: 'mutation { addNote(body: "zipped") { id } }' })),
          });
        const refused = await send('member-1');
        assert.equal(refused.status, 415, encoding);
        assert.deepEqual(await refused.json(), { errors: [{ message: 'The request body must not be compressed.', extensions: { code: 'BAD_USER_INPUT' } }] });
        const anonymous = await send();
        await anonymous.arrayBuffer();
        assert.equal(anonymous.status, 401, `${encoding} without a token`);
      }
      assert.equal(calls.length, before);
      const identity = await post(http_.url, 'member-1', { query: WHOAMI }, { 'content-encoding': 'identity' });
      assert.equal(identity.status, 200);
    });

    it('refuses a transfer coding other than chunked with 415 after the token check, and runs nothing', async () => {
      const { gzipSync } = await import('node:zlib');
      const before = calls.length;
      const zipped = gzipSync(JSON.stringify({ query: 'mutation { addNote(body: "zipped") { id } }' }));
      for (const coding of ['gzip, chunked', 'deflate, chunked', 'GZIP, CHUNKED']) {
        // The body is held back: the refusal comes from the headers alone, and a
        // body already in flight could turn it into a reset.
        const refused = await rawRequest(http_.port, requestHead({ Authorization: 'Bearer member-1', 'Transfer-Encoding': coding }), { body: chunk(zipped), bodyDelayMs: 1500, waitMs: 2500 });
        assert.equal(refused.status, 415, coding);
        assert.deepEqual(JSON.parse(refused.text), { errors: [{ message: 'The request body must not be compressed.', extensions: { code: 'BAD_USER_INPUT' } }] }, coding);
        const anonymous = await rawRequest(http_.port, requestHead({ 'Transfer-Encoding': coding }), { body: chunk(zipped), bodyDelayMs: 1500, waitMs: 2500 });
        assert.equal(anonymous.status, 401, `${coding} without a token`);
      }
      assert.equal(calls.length, before);
      const plain = await rawRequest(http_.port, requestHead({ Authorization: 'Bearer member-1', 'Transfer-Encoding': 'Chunked' }), { body: chunk(JSON.stringify({ query: WHOAMI })), waitMs: 1500 });
      assert.equal(plain.status, 200);
    });

    it('never takes a token from a cookie', async () => {
      const { status } = await post(http_.url, undefined, { query: WHOAMI }, { cookie: 'token=member-1; authorization=Bearer member-1' });
      assert.equal(status, 401);
    });

    it('answers 401 before the parser sees a body that is not even JSON', async () => {
      const { status, body } = await post(http_.url, undefined, '{ this is not json');
      assert.equal(status, 401);
      assert.equal(body.errors[0].extensions.code, 'UNAUTHENTICATED');
    });

    it('refuses before reading any of a stated-length body: the 401 comes while the body is held back', async () => {
      const head = requestHead({ 'Content-Length': '2000000' });
      const before = http_.sockets.length;
      const result = await rawRequest(http_.port, head, { body: Buffer.alloc(2_000_000, 'a'), bodyDelayMs: 2000, waitMs: 4000 });
      assert.equal(result.status, 401);
      assert.ok(result.firstByteMs !== null && result.firstByteMs < 1000, `answered after ${result.firstByteMs} ms`);
      assert.ok(result.closedMs !== null && result.closedMs < 1500, 'the server closed the connection without waiting for the body');
      assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head), 'the server read the headers and nothing more');
    });

    it('refuses before reading any of a chunked body, too', async () => {
      const head = requestHead({ 'Transfer-Encoding': 'chunked' });
      const before = http_.sockets.length;
      const result = await rawRequest(http_.port, head, { body: chunk('{"query":"{ whoami { userId } }"}'), bodyDelayMs: 2000, waitMs: 4000 });
      assert.equal(result.status, 401);
      assert.ok(result.firstByteMs !== null && result.firstByteMs < 1000);
      assert.match(result.head, /connection: close/i);
      assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head));
    });

    it('answers 401, not 413, to a token-less request that states an over-limit length', async () => {
      const result = await rawRequest(http_.port, requestHead({ 'Content-Length': String(50 * 1024 * 1024) }), { waitMs: 2000 });
      assert.equal(result.status, 401);
    });

    it('answers 401 to every method, content type and path suffix without a token', async () => {
      const cases: [string, string, Record<string, string>][] = [
        ['GET', `/graphql?query=${encodeURIComponent(WHOAMI)}`, {}],
        ['GET', '/graphql', { Accept: 'text/html' }], // GraphiQL
        ['OPTIONS', '/graphql', { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' }], // CORS preflight
        ['HEAD', '/graphql', {}],
        ['PUT', '/graphql', { 'Content-Length': '2' }],
        ['QUERY', '/graphql', { 'Content-Length': '2' }],
        ['GET', '/graphql?x=/health', {}], // Yoga's health check matches any URL ending in /health
        ['GET', '/graphql?x=/ready', {}],
        ['POST', '/graphql?x=/health', { 'Content-Length': '2' }],
        ['POST', '/graphql', { 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': '2' }],
        ['POST', '/graphql', { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': '2' }],
        ['POST', '/graphql', { 'Content-Type': 'application/graphql', 'Content-Length': '2' }],
      ];
      for (const [method, target, headers] of cases) {
        const lines = [`${method} ${target} HTTP/1.1`, 'Host: 127.0.0.1'];
        for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
        const result = await rawRequest(http_.port, `${lines.join('\r\n')}\r\n\r\n`, { waitMs: 2000 });
        assert.equal(result.status, 401, `${method} ${target} ${JSON.stringify(headers)}`);
      }
    });

    it('hands authenticate the request’s own headers, once per request', async () => {
      const before = auth.calls();
      const tenant = newWire();
      await post(http_.url, 'member-1', { query: WHOAMI }, { 'Tenant-Id': tenant, cookie: 'a=b' });
      assert.equal(auth.calls(), before + 1);
      const headers = auth.seen.at(-1)!;
      assert.equal(headers.get('authorization'), 'Bearer member-1');
      assert.equal(headers.get('tenant-id'), tenant);
      assert.equal(headers.get('cookie'), 'a=b');
      assert.equal(headers.get('content-type'), 'application/json');
    });
  });

  describe('running documents', () => {
    it('runs any document through the runner, for the caller the token names', async () => {
      const { status, body } = await post(http_.url, 'member-3', { query: WHOAMI });
      assert.equal(status, 200);
      assert.deepEqual(body, { data: { whoami: { userId: auth.callers.get('member-3')!.userId, roles: ['MEMBER'] } } });
      assert.equal(calls.at(-1)?.userId, uuidOf(auth.callers.get('member-3')!.userId));
    });

    it('runs introspection in development', async () => {
      const { status, body } = await post(http_.url, 'member-1', { query: '{ __schema { queryType { name } } }' });
      assert.equal(status, 200);
      assert.equal(body.data.__schema.queryType.name, 'Query');
    });

    it('puts each request’s own caller in its run, with 100 requests at once', async () => {
      const tokens = [...auth.callers.keys()].filter((t) => t.startsWith('member-'));
      const results = await Promise.all(
        Array.from({ length: 100 }, async (_, i) => {
          const token = tokens[i % tokens.length]!;
          const { status, body } = await post(http_.url, token, { query: WHOAMI });
          return status === 200 && body.data?.whoami?.userId === auth.callers.get(token)!.userId;
        }),
      );
      assert.equal(results.filter(Boolean).length, 100);
    });

    it('lets the runner refuse a caller without the role, as FORBIDDEN', async () => {
      const { status, body } = await post(http_.url, 'member-1', { query: '{ adminReport }' });
      assert.equal(status, 200);
      assert.equal(body.errors[0].extensions.code, 'FORBIDDEN');
      assert.equal((await post(http_.url, 'admin', { query: '{ adminReport }' })).body.data.adminReport, 'all good');
    });

    it('keeps a declared error in the payload with its type name', async () => {
      const { status, body } = await post(http_.url, 'member-1', {
        query: 'mutation ($b: String!) { addNote(body: $b) { id errors { __typename ... on BodyTaken { message } } } }',
        variables: { b: 'taken' },
      });
      assert.equal(status, 200);
      assert.deepEqual(body, { data: { addNote: { id: null, errors: [{ __typename: 'BodyTaken', message: 'That body is taken.' }] } } });
    });

    it('masks what a handler throws: no message, no stack, only the table’s code', async () => {
      const { status, body } = await post(http_.url, 'member-1', { query: '{ broken }' });
      assert.equal(status, 200);
      assert.deepEqual(body.errors.map((e: any) => [e.message, e.extensions]), [['Unexpected error.', { code: 'INTERNAL_SERVER_ERROR' }]]);
      assert.doesNotMatch(JSON.stringify(body), /secret|srv|stack|handler\.ts/);
    });

    it('answers a syntax error, an invalid document and bad variables as BAD_USER_INPUT with 400', async () => {
      for (const request of [{ query: '{ whoami {' }, { query: '{ nope }' }, { query: ECHO, variables: { text: 5 } }, { query: ECHO }]) {
        const { status, body } = await post(http_.url, 'member-1', request);
        assert.equal(body.errors?.[0]?.extensions?.code, 'BAD_USER_INPUT', JSON.stringify(request));
        assert.deepEqual(Object.keys(body.errors[0].extensions), ['code']);
        assert.ok(status === 400 || status === 200, `${status} for ${JSON.stringify(request)}`);
      }
      assert.equal((await post(http_.url, 'member-1', { query: '{ nope }' })).status, 400);
    });

    it('answers a body that is not JSON as BAD_USER_INPUT with 400, without the parser’s own message', async () => {
      const { status, body } = await post(http_.url, 'member-1', '{ this is not json');
      assert.equal(status, 400);
      assert.deepEqual(body, { errors: [{ message: 'POST body sent invalid JSON.', extensions: { code: 'BAD_USER_INPUT' } }] });
    });

    it('answers a wrong or missing operation name as BAD_USER_INPUT with 400, and logs nothing', async () => {
      const two = 'query A { whoami { userId } } query B { echo(text: "b") }';
      const logged = logger.entries.length;
      for (const request of [{ query: two }, { query: two, operationName: 'C' }, { query: WHOAMI, operationName: 'Nope' }]) {
        const { status, body } = await post(http_.url, 'member-1', request);
        assert.equal(status, 400, JSON.stringify(request));
        assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT', JSON.stringify(request));
        assert.doesNotMatch(body.errors[0].message, /^Unexpected error/);
      }
      assert.equal(logger.entries.length, logged);
    });

    it('gives a link as the linked entity’s ID, whether the handler returned the whole entity or its bare ID', async () => {
      for (const wholeShelf of [true, false]) {
        const { status, body } = await post(http_.url, 'member-1', { query: 'query($w: Boolean!) { book(wholeShelf: $w) { id title shelf { id } } }', variables: { w: wholeShelf } });
        assert.equal(status, 200);
        assert.deepEqual(body, { data: { book: { id: wireOf(BOOK_ID), title: 'Dune', shelf: { id: wireOf(SHELF_ID) } } } });
      }
    });

    it('refuses a document that reads past a link’s ID as BAD_USER_INPUT, naming the field, and runs nothing', async () => {
      const before = calls.length;
      for (const query of [
        '{ book(wholeShelf: true) { shelf { id name } } }',
        '{ book(wholeShelf: true) { shelf { ...S } } } fragment S on Shelf { name }',
      ]) {
        const { body } = await post(http_.url, 'member-1', { query });
        assert.deepEqual(body, {
          errors: [{ message: "A link gives only the linked entity's ID, so Book.shelf may select only id; this document selects name.", extensions: { code: 'BAD_USER_INPUT' } }],
        });
      }
      assert.equal(calls.length, before);
    });

    it('refuses a document of more than 10,000 tokens as BAD_USER_INPUT with 400, runs nothing and logs nothing', async () => {
      const before = calls.length;
      const logged = logger.entries.length;
      // A chain of 3000 named fragments, some 100 KiB: validating it would run out of stack.
      const chain = `{ book(wholeShelf: true) { shelf { ...F0 } } } ${Array.from({ length: 3000 }, (_, i) => `fragment F${i} on Shelf { ...F${i + 1} }`).join(' ')} fragment F3000 on Shelf { id }`;
      const wide = `{ whoami { ${'userId '.repeat(10_000)}} }`;
      for (const query of [chain, wide]) {
        const { status, body } = await post(http_.url, 'member-1', { query });
        assert.equal(status, 400);
        assert.equal(body.errors.length, 1);
        assert.deepEqual(body.errors[0].extensions, { code: 'BAD_USER_INPUT' });
        assert.match(body.errors[0].message, /Document contains more tha[nt] 10000 tokens/);
      }
      assert.equal(calls.length, before);
      assert.equal(logger.entries.length, logged);
    });

    it('answers a document nested too deeply as BAD_USER_INPUT, never as an internal error, runs nothing and logs nothing', async () => {
      const before = calls.length;
      const logged = logger.entries.length;
      // 3 tokens a level, so within the token limit: the deepest run out of
      // stack in Yoga (400 here), the rest pass it and the runner refuses them
      // for its depth limit.
      for (const depth of [20, 1000, 2000, 2500, 3000, 3300]) {
        const query = `{ whoami { ${'... { '.repeat(depth)}userId ${'} '.repeat(depth)}} }`;
        const { status, body } = await post(http_.url, 'member-1', { query });
        assert.equal(body.errors?.length, 1, String(depth));
        assert.deepEqual(body.errors[0].extensions, { code: 'BAD_USER_INPUT' }, String(depth));
        assert.equal(body.data, undefined, String(depth));
        if (body.errors[0].message === 'The document is nested too deeply.') assert.equal(status, 400, String(depth));
        else assert.equal(status, 200, String(depth));
      }
      assert.equal(calls.length, before);
      assert.equal(logger.entries.length, logged);
    });

    it('refuses batches', async () => {
      const { status, body } = await post(http_.url, 'member-1', [{ query: WHOAMI }, { query: WHOAMI }]);
      assert.equal(status, 400);
      assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
    });

    it('refuses subscriptions', async () => {
      const { body } = await post(http_.url, 'member-1', { query: 'subscription { whoami { userId } }' });
      assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
    });

    it('keeps the connection of an authenticated request open for the next one', async () => {
      const body = JSON.stringify({ query: WHOAMI });
      const result = await rawRequest(http_.port, requestHead({ Authorization: 'Bearer member-1', 'Content-Length': String(Buffer.byteLength(body)) }) + body, {
        waitMs: 1500,
      });
      assert.equal(result.status, 200);
      assert.equal(result.closedMs, null, 'the server left the connection open');
      assert.doesNotMatch(result.head, /connection: close/i);
    });
  });

  describe('the request form', () => {
    it('refuses GET, even for a query, and runs nothing', async () => {
      const before = calls.length;
      const response = await fetch(`${http_.url}/graphql?query=${encodeURIComponent(WHOAMI)}`, { headers: { authorization: 'Bearer member-1' } });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('allow'), 'POST');
      assert.equal(response.headers.get('connection'), 'close');
      assert.equal(((await response.json()) as any).errors[0].extensions.code, 'BAD_USER_INPUT');
      assert.equal(calls.length, before);
    });

    it('serves no GraphiQL page, landing page, CORS preflight or health check', async () => {
      const graphiql = await fetch(`${http_.url}/graphql`, { headers: { authorization: 'Bearer member-1', accept: 'text/html' } });
      assert.equal(graphiql.status, 405);
      assert.doesNotMatch(await graphiql.text(), /<html/i);
      const preflight = await fetch(`${http_.url}/graphql`, {
        method: 'OPTIONS',
        headers: { authorization: 'Bearer member-1', origin: 'https://evil.example', 'access-control-request-method': 'POST' },
      });
      await preflight.arrayBuffer();
      assert.equal(preflight.status, 405);
      assert.equal(preflight.headers.get('access-control-allow-origin'), null);
      // Other paths (/, /health, /graphqlx) never reach the surface: the router sends it /graphql only.
    });

    it('has no health check, even for a token holder, whatever the URL ends with', async () => {
      for (const [method, target] of [
        ['GET', '/graphql?x=/health'],
        ['POST', '/graphql?x=/health'],
        ['DELETE', '/graphql?a/health'],
        ['GET', '/graphql?/health'],
      ] as const) {
        const response = await fetch(`${http_.url}${target}`, {
          method,
          headers: { authorization: 'Bearer member-1', 'content-type': 'text/plain' },
          ...(method === 'POST' ? { body: 'x' } : {}),
        });
        await response.arrayBuffer();
        assert.equal(response.headers.get('x-yoga-id'), null, `${method} ${target}`);
        assert.equal(response.status, method === 'POST' ? 415 : 405, `${method} ${target}`);
      }
      const json = await fetch(`${http_.url}/graphql?x=/health`, {
        method: 'POST',
        headers: { authorization: 'Bearer member-1', 'content-type': 'application/json' },
        body: JSON.stringify({ query: WHOAMI }),
      });
      assert.equal(json.headers.get('x-yoga-id'), null);
      assert.equal(((await json.json()) as any).data.whoami.userId, auth.callers.get('member-1')!.userId);
    });

    it('refuses multipart uploads, even with a valid token, and runs nothing', async () => {
      const before = calls.length;
      const form = new FormData();
      form.set('operations', JSON.stringify({ query: 'mutation { addNote(body: "multipart") { id } }' }));
      form.set('map', '{}');
      const response = await fetch(`${http_.url}/graphql`, { method: 'POST', headers: { authorization: 'Bearer member-1' }, body: form });
      assert.equal(response.status, 415);
      assert.equal(response.headers.get('connection'), 'close');
      await response.arrayBuffer();
      assert.equal(calls.length, before);
    });

    it('refuses form posts and application/graphql bodies', async () => {
      for (const [type, body] of [
        ['application/x-www-form-urlencoded', `query=${encodeURIComponent(WHOAMI)}`],
        ['application/graphql', WHOAMI],
        ['text/plain', JSON.stringify({ query: WHOAMI })],
        ['application/json, text/plain', JSON.stringify({ query: WHOAMI })],
      ] as const) {
        const { status } = await post(http_.url, 'member-1', body, { 'content-type': type });
        assert.equal(status, 415, type);
      }
    });

    it('refuses, before running anything, a request that accepts no JSON answer', async () => {
      const before = calls.length;
      for (const accept of ['text/event-stream', 'multipart/mixed', 'text/html']) {
        const { status } = await post(http_.url, 'member-1', { query: 'mutation { addNote(body: "x") { id } }' }, { accept });
        assert.equal(status, 406, accept);
      }
      assert.equal(calls.length, before);
      const { status, headers } = await post(http_.url, 'member-1', { query: WHOAMI }, { accept: 'text/event-stream, application/json' });
      assert.equal(status, 200);
      assert.match(headers.get('content-type') ?? '', /^application\/json/);
    });
  });

  describe('the body limit (1 MiB by default)', () => {
    const MiB = 1024 * 1024;
    const padded = (size: number) => {
      const request = (filler: string) => JSON.stringify({ query: WHOAMI, extensions: { filler } });
      return request('x'.repeat(size - Buffer.byteLength(request(''))));
    };

    it('accepts a body of exactly 1 MiB, by stated length and chunked', async () => {
      const body = padded(MiB);
      assert.equal(Buffer.byteLength(body), MiB);
      const { status } = await post(http_.url, 'member-1', body);
      assert.equal(status, 200);
      const result = await rawRequest(http_.port, requestHead({ Authorization: 'Bearer member-1', 'Transfer-Encoding': 'chunked' }), {
        body: chunk(body),
        waitMs: 3000,
      });
      assert.equal(result.status, 200);
    });

    it('refuses a stated length over 1 MiB with 413 and Connection: close, before reading the body', async () => {
      const head = requestHead({ Authorization: 'Bearer member-1', 'Content-Length': String(MiB + 1) });
      const before = http_.sockets.length;
      const result = await rawRequest(http_.port, head, { body: Buffer.alloc(MiB + 1, 'a'), bodyDelayMs: 2000, waitMs: 4000 });
      assert.equal(result.status, 413);
      assert.match(result.head, /connection: close/i);
      assert.ok(result.firstByteMs !== null && result.firstByteMs < 1000);
      assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head));
      assert.deepEqual(JSON.parse(result.text), { errors: [{ message: 'The request body is too large.', extensions: { code: 'BAD_USER_INPUT' } }] });
    });

    it('refuses a chunked body that grows past 1 MiB with 413 and Connection: close, and runs nothing', async () => {
      const before = calls.length;
      const result = await rawRequest(http_.port, requestHead({ Authorization: 'Bearer member-1', 'Transfer-Encoding': 'chunked' }), {
        body: chunk(padded(MiB + 1)),
        waitMs: 3000,
      });
      assert.equal(result.status, 413);
      assert.match(result.head, /connection: close/i);
      assert.deepEqual(JSON.parse(result.text), { errors: [{ message: 'The request body is too large.', extensions: { code: 'BAD_USER_INPUT' } }] });
      assert.equal(calls.length, before);
    });

    it('refuses a chunked body that crosses the limit and never ends, without waiting for the rest', async () => {
      const piece = chunk(Buffer.alloc(256 * 1024, 'a'), false);
      const result = await rawRequest(http_.port, requestHead({ Authorization: 'Bearer member-1', 'Transfer-Encoding': 'chunked' }), {
        body: Buffer.concat([piece, piece, piece, piece, piece]),
        waitMs: 3000,
      });
      // A client still sending may see a reset instead of the 413.
      assert.ok(result.status === 413 || result.status === null, String(result.status));
      assert.ok(result.closedMs !== null && result.closedMs < 1000, 'the server closed the connection rather than wait for the end of the body');
    });

  });
});

describe('a smaller body limit', () => {
  let http_: Listening;
  const auth = testAuthenticate(SERVICE_NAME);
  before(async () => {
    http_ = await serveSurface({ runner: await createRunner(), tokenCheck: auth.tokenCheck, mode: 'development', maxRequestBodySize: 2048, logger: memoryLogger() });
  });
  after(async () => {
    await http_.close();
  });

  it('is applied as configured', async () => {
    assert.equal((await post(http_.url, 'member-1', { query: ECHO, variables: { text: 'small' } })).status, 200);
    assert.equal((await post(http_.url, 'member-1', { query: ECHO, variables: { text: 'x'.repeat(3000) } })).status, 413);
  });
});
