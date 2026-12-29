// Which requests are taken, from their head and then their body.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { gzipSync } from 'node:zlib';
import { createGraphqlSurface } from '../src/index.ts';
import { ask, askHttp2, chunked, exchange, head, request } from './support/client.ts';
import { callerDecision, fakeRunner } from './support/fakes.ts';
import { serve, until, type Host } from './support/server.ts';

const MiB = 1024 * 1024;
const fake = fakeRunner();
const decision = callerDecision();
let host: Host;
let small: Host;
let host2: Host;
before(async () => {
  const surface = createGraphqlSurface({ runner: fake.runner });
  const smallSurface = createGraphqlSurface({ runner: fake.runner, maxRequestBodySize: 100 });
  host = await serve((req, res) => surface.handle(req, res, decision));
  small = await serve((req, res) => smallSurface.handle(req, res, decision));
  host2 = await serve((req, res) => smallSurface.handle(req, res, decision), 2);
});
after(() => Promise.all([host.close(), small.close(), host2.close()]));
beforeEach(() => void (fake.requests.length = 0));

function isBadInput(text: string): void {
  const { errors, ...rest } = JSON.parse(text);
  assert.deepEqual(rest, {});
  assert.equal(errors.length, 1);
  assert.deepEqual(errors, [{ message: errors[0].message, extensions: { code: 'BAD_USER_INPUT' } }]);
  assert.equal(typeof errors[0]!.message, 'string');
}

describe('a request refused by its head', () => {
  const GET = { method: 'GET' };
  type Row = [label: string, headers: Record<string, string | string[] | undefined>, status: number, more?: Record<string, string>];
  const identity = { 'accept-encoding': 'identity' };
  const rows: Row[] = [
    ['GET', GET, 405, { allow: 'POST' }],
    ['OPTIONS, as a browser asks first', { method: 'OPTIONS', origin: 'https://evil.example', 'access-control-request-method': 'POST' }, 405, { allow: 'POST' }],
    ['PUT', { method: 'PUT' }, 405, { allow: 'POST' }],
    ['gzip', { 'content-encoding': 'gzip' }, 415, identity],
    ['two content codings', { 'content-encoding': ['identity', 'gzip'] }, 415, identity],
    ['a gzip transfer coding', { 'transfer-encoding': 'gzip, chunked' }, 415, identity],
    ['no Content-Type', { 'content-type': undefined }, 415],
    ['text/plain', { 'content-type': 'text/plain' }, 415],
    ['multipart', { 'content-type': 'multipart/form-data; boundary=x' }, 415],
    ['application/graphql', { 'content-type': 'application/graphql' }, 415],
    ['another charset', { 'content-type': 'application/json; charset=utf-16' }, 415],
    ['a second Content-Type', { 'content-type': ['application/json', 'text/plain'] }, 415],
    ['an Accept of graphql-response alone', { accept: 'application/graphql-response+json' }, 406],
    ['an Accept that gives JSON a q of 0', { accept: 'application/json;q=0, */*' }, 406],
    ['a stated length over the limit', { 'content-length': String(MiB + 1) }, 413],
  ];

  for (const [label, { method = 'POST', ...headers }, status, more = {}] of rows) {
    it(`${label}: ${status}`, async () => {
      const length = headers['transfer-encoding'] ? {} : { 'content-length': '500000' };
      const { answers, closed, continued } = await exchange(host.port, head({ ...length, expect: '100-continue', ...headers }, method as string));
      assert.deepEqual([answers.length, answers[0]?.status, closed, continued], [1, status, true, false]);
      const got = answers[0]!;
      isBadInput(got.text);
      for (const name of ['allow', 'accept-encoding', 'www-authenticate']) assert.equal(got.headers[name], more[name], name);
      assertCommonHeaders(got.headers);
      const call = host.calls.at(-1)!;
      await until(() => call.state === 'resolved', 'handle to resolve');
      assert.equal(call.taken, 0);
      assert.equal(fake.requests.length, 0);
    });
  }

  it('gives the first row that fits', async () => {
    // Each request also breaks every later row; one fault is taken away at a time.
    const faults: [string, string, number, string | undefined][] = [
      ['content-encoding', 'gzip', 415, 'identity'],
      ['transfer-encoding', 'gzip, chunked', 415, 'identity'],
      ['content-type', 'text/plain', 415, undefined],
      ['accept', 'text/html', 406, undefined],
    ];
    const all = Object.fromEntries(faults);
    assert.equal((await exchange(host.port, head(all, 'PUT'))).answers[0]?.status, 405);
    const left: Record<string, string> = all;
    for (const [name, , status, encoding] of faults) {
      const { answers } = await exchange(host.port, head(left));
      assert.deepEqual([answers[0]?.status, answers[0]?.headers['accept-encoding']], [status, encoding], name);
      delete left[name];
    }
    // A stated length and a transfer coding can't both be sent, so the last row goes on its own.
    const tooLong = { 'content-length': String(MiB + 1) };
    assert.equal((await exchange(host.port, head({ ...tooLong, accept: 'text/html' }))).answers[0]?.status, 406);
    assert.equal((await exchange(host.port, head({ ...tooLong, 'content-type': 'text/plain' }))).answers[0]?.status, 415);
    assert.equal((await exchange(host.port, head({ ...tooLong, 'content-encoding': 'gzip' }))).answers[0]?.headers['accept-encoding'], 'identity');
    assert.equal(fake.requests.length, 0);
  });

  it('answers a HEAD with a 405 and no body', async () => {
    const { answers, raw, closed } = await exchange(host.port, head({}, 'HEAD'), { bodiless: true });
    assert.deepEqual([answers[0]?.status, answers[0]?.headers.allow, closed, raw.endsWith('\r\n\r\n')], [405, 'POST', true, true]);
  });

  it('takes the harmless forms of the same headers', async () => {
    const forms: Record<string, string>[] = [
      { 'content-type': 'Application/JSON; Charset="UTF-8"' },
      { 'content-encoding': 'identity' },
      { accept: '*/*' },
      { accept: 'application/graphql-response+json, application/json;q=0.1' },
      { origin: 'https://evil.example' },
    ];
    for (const headers of forms) {
      const { status, headers: got } = await ask(host.port, { query: '{ a }' }, headers);
      assert.equal(status, 200, JSON.stringify(headers));
      assertCommonHeaders(got);
    }
  });
});

function assertCommonHeaders(headers: Record<string, string>): void {
  assert.equal(headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(headers).filter((name) => name.startsWith('access-control-')), []);
}

it('runs nothing for a GET that holds a document', async () => {
  for (const target of ['/graphql?query={a}', '/graphql?query=mutation{addNote(body:%22x%22){id}}&operationName=x', '/graphql?extensions={}']) {
    assert.equal((await exchange(host.port, head({}, 'GET', target))).answers[0]?.status, 405);
  }
  assert.equal(fake.requests.length, 0);
});

it('answers alike whatever the Host header and the target hold', async () => {
  const text = JSON.stringify({ query: '{ a }' });
  for (const [name, target] of [['a b', '/graphql'], ['[', '/graphql'], ['%zz', '//evil.example/x'], ['x/../y', '/graphql/health?x=/health'], ['h', 'http://evil.example/health'], ['h', '/graphql?query={b}']] as const) {
    const { answers } = await exchange(host.port, request(text, { host: name }, 'POST', target), { count: 1 });
    assert.deepEqual([answers[0]?.status, answers[0]?.text], [200, '{"data":{}}'], `${name} ${target}`);
  }
  assert.deepEqual(new Set(fake.requests.map(({ document }) => document)), new Set(['{ a }']));
});

describe('the body limit', () => {
  /** A good body of exactly `size` bytes. */
  const sized = (size: number) => {
    const bare = JSON.stringify({ query: '', x: 'é' });
    return JSON.stringify({ query: 'a'.repeat(size - Buffer.byteLength(bare)), x: 'é' });
  };
  for (const [label, limit, target] of [['the default', MiB, () => host], ['its own', 100, () => small]] as const) {
    it(`takes a body of exactly ${label} limit, and refuses one byte more, stated or chunked`, async () => {
      const { port } = target();
      const exact = sized(limit);
      assert.equal(Buffer.byteLength(exact), limit);
      assert.equal((await ask(port, exact)).status, 200);
      const chunkedHead = head({ 'transfer-encoding': 'chunked' });
      const taken = await exchange(port, [chunkedHead, chunked(exact)], { count: 1 });
      assert.deepEqual([taken.answers[0]?.status, taken.closed], [200, false]);
      assert.equal(fake.requests.length, 2);

      const stated = await exchange(port, head({ 'content-length': String(limit + 1) }));
      assert.deepEqual([stated.answers[0]?.status, stated.closed], [413, true]);
      isBadInput(stated.answers[0]!.text);
      const over = await exchange(port, [chunkedHead, chunked(sized(limit + 1), false)]);
      assert.equal(over.closed, true);
      // A client still sending when the connection closes may see a reset in place of the answer.
      if (limit === 100 || over.answers.length) assert.equal(over.answers[0]?.status, 413);
      assert.equal(fake.requests.length, 2);
    });
  }

  it('holds on HTTP/2 too, for the stream alone', async () => {
    const session = http2.connect(`http://127.0.0.1:${host2.port}`);
    try {
      assert.equal((await askHttp2(session, sized(100))).status, 200);
      const over = await askHttp2(session, sized(101), {}, false);
      assert.deepEqual([over.status, over.resetCode], [413, 0]);
      const stated = await askHttp2(session, 'x', { 'content-length': '101', expect: '100-continue' }, false);
      assert.deepEqual([stated.status, stated.continued, host2.calls.at(-1)!.takenBeforeAnswer], [413, false, 0]);
      const waited = await askHttp2(session, sized(100), { expect: '100-continue' });
      assert.deepEqual([waited.status, waited.continued], [200, true]);
      assert.equal(host2.connections.length, 1);
    } finally {
      session.destroy();
    }
  });

  it('says 100 Continue once the head has passed', async () => {
    const text = JSON.stringify({ query: '{ a }' });
    const { raw } = await exchange(host.port, [head({ 'content-length': String(text.length), expect: '100-continue' }), 50, text], { count: 1 });
    assert.match(raw, /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 /);
  });
});

describe('the body', () => {
  const bad: [string, string | Buffer][] = [
    ['nothing', ''],
    ['not JSON', '{ secret-text }'],
    ['compressed bytes', gzipSync('{"query":"{ a }"}')],
    ['not UTF-8', Buffer.concat([Buffer.from('{"query":"'), Buffer.from([0xff, 0xc0]), Buffer.from('"}')])],
    ['a batch', '[{"query":"{ secret }"}]'],
    ['null', 'null'],
    ['a string', '"{ secret }"'],
    ['no query', '{}'],
    ['a hash alone', '{"extensions":{"persistedQuery":{"version":1,"sha256Hash":"secret"}}}'],
    ['an ID alone', '{"id":"secret","documentId":"secret"}'],
    ['a query that is not a string', '{"query":["{ secret }"]}'],
    ['a null query', '{"query":null}'],
    ['a query under __proto__', '{"__proto__":{"query":"{ secret }"}}'],
    ['variables as an array', '{"query":"{ a }","variables":["secret"]}'],
    ['variables as text', '{"query":"{ a }","variables":"{}"}'],
    ['an operationName that is a number', '{"query":"{ a }","operationName":1}'],
    ['1 MiB of [', '['.repeat(MiB)],
    ['arrays 500,000 deep', '['.repeat(MiB / 2) + ']'.repeat(MiB / 2)],
  ];
  for (const [label, body] of bad) {
    it(`refuses ${label} with a 400, and keeps the connection`, async () => {
      const text = Buffer.from(body);
      const both = [head({ 'content-length': String(text.length) }), text, request({ query: '{ after }' })];
      const { answers, closed } = await exchange(host.port, both, { count: 2 });
      assert.deepEqual([answers.map(({ status }) => status), closed], [[400, 200], false]);
      isBadInput(answers[0]!.text);
      assert.doesNotMatch(answers[0]!.text, /secret|Unexpected token|position/);
      assert.deepEqual(host.calls.slice(-2).map(({ state }) => state), ['resolved', 'resolved']);
      assert.deepEqual(fake.requests.map(({ document }) => document), ['{ after }']);
    });
  }

  it('hands its three members over unchanged, and ignores every other one', async () => {
    const members = [
      { query: '', variables: {}, operationName: '' },
      { query: ' { é } # 😀', variables: { a: [1, { b: null }], é: 'x' }, operationName: 'Op' },
      { query: '{ a }', variables: null, operationName: null },
    ];
    for (const { query, ...rest } of members) {
      assert.equal((await ask(host.port, { extensions: [{ persistedQuery: 1 }], query, ...rest, mode: 'x', caller: { userId: 'someone else' }, document: '{ other }' })).status, 200);
      const { caller, ...given } = fake.requests.at(-1)!;
      assert.deepEqual(given, { document: query, ...rest });
      assert.equal(caller, decision.caller);
    }
    await ask(host.port, { query: '{ a }' });
    assert.deepEqual([fake.requests.at(-1)!.variables, fake.requests.at(-1)!.operationName], [undefined, undefined]);
  });

  it('hands over deep variables and a __proto__ among them as they are', async () => {
    const depth = 100_000;
    assert.equal((await ask(host.port, `{"query":"{ a }","variables":{"deep":${'['.repeat(depth)}${']'.repeat(depth)}}}`)).status, 200);
    assert.ok(Array.isArray(fake.requests[0]!.variables!.deep));
    assert.equal((await ask(host.port, '{"query":"{ a }","variables":{"__proto__":{"polluted":true}},"__proto__":{"operationName":"x"}}')).status, 200);
    const { variables, operationName } = fake.requests[1]!;
    assert.deepEqual([Object.keys(variables!), Object.getPrototypeOf(variables), operationName], [['__proto__'], Object.prototype, undefined]);
    assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  });
});
