// What a document is answered with, and what the host gets when that fails.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http2, { type Http2ServerRequest } from 'node:http2';
import type { NodeRequest, NodeResponse } from 'node-http-refusal';
import { createGraphqlSurface } from '../src/index.ts';
import { ask, askHttp2, exchange, request } from './support/client.ts';
import { callerDecision, errorBody, fakeRunner, ok, refused } from './support/fakes.ts';
import { serve, until, type Host } from './support/server.ts';

const FAILED = errorBody('Unexpected error.', 'INTERNAL_SERVER_ERROR');
const DOCUMENT = { query: '{ a }' };
const fake = fakeRunner();
const surface = createGraphqlSurface({ runner: fake.runner });
/** What a test does to a response before the surface has it. */
let tamper: (res: NodeResponse, req: NodeRequest) => void = () => {};
let host: Host;
let host2: Host;
before(async () => {
  const handle = (req: NodeRequest, res: NodeResponse) => {
    tamper(res, req);
    return surface.handle(req, res, callerDecision());
  };
  host = await serve(handle);
  host2 = await serve(handle, 2);
});
after(() => Promise.all([host.close(), host2.close()]));

async function answered(result: unknown) {
  fake.run = () => result;
  const { status, headers, text, closed } = await ask(host.port, DOCUMENT);
  return { status, headers, closed, body: JSON.parse(text), call: host.calls.at(-1)! };
}

describe('how a document ended', () => {
  const declared = { result: {}, errors: [{ __typename: 'NotFound', message: 'None.' }] };
  const data = { note: { id: null, errors: [{ __typename: 'BodyTaken', message: 'm'.repeat(501) }] } };
  const refusal = (code: string) => [{ message: 'Why.', locations: [{ line: 1, column: 2 }], extensions: { code } }];
  const missing = { message: 'Refused.', scope: 'notes:write' };
  const endings: [string, object, number, object][] = [
    ['ok', ok(data), 200, { data }],
    ['notFound', { outcome: 'notFound', ...declared, result: null, response: { data: { note: null } } }, 200, { data: { note: null } }],
    ['declaredError', { outcome: 'declaredError', ...declared, response: { data } }, 200, { data }],
    ['badInput', refused('badInput', refusal('BAD_USER_INPUT')), 400, { errors: refusal('BAD_USER_INPUT') }],
    ['missingScope', refused('missingScope', refusal('FORBIDDEN'), missing), 403, { errors: refusal('FORBIDDEN') }],
    ['notAllowed', refused('notAllowed', refusal('FORBIDDEN')), 403, { errors: refusal('FORBIDDEN') }],
    ['outdated', refused('outdated', refusal('CONFLICT')), 409, { errors: refusal('CONFLICT') }],
    ['internal', refused('internal', FAILED.errors), 500, FAILED],
  ];
  for (const [outcome, result, status, body] of endings) {
    it(`${outcome}: ${status}, resolving, with the connection kept`, async () => {
      fake.run = ({ document }) => (document === '{ after }' ? ok() : result);
      const { answers, closed } = await exchange(host.port, [request(DOCUMENT), 40, request({ query: '{ after }' })], { count: 2 });
      assert.deepEqual([answers.map((answer) => answer.status), closed], [[status, 200], false]);
      const { headers, text } = answers[0]!;
      assert.deepEqual(JSON.parse(text), body);
      assert.equal(headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(headers['cache-control'], 'no-store');
      assert.deepEqual(Object.keys(headers).filter((name) => /^(www-authenticate|access-control-.*)$/.test(name)), []);
      assert.deepEqual(host.calls.slice(-2).map(({ state }) => state), ['resolved', 'resolved']);
    });
  }

  it('drops what a response holds beside its data', async () => {
    const { status, body } = await answered({ outcome: 'ok', result: 1, response: { data: { a: 1 }, extensions: { trace: 'x' }, hasNext: false } });
    assert.deepEqual([status, body], [200, { data: { a: 1 } }]);
  });
});

describe('the size of a refusal', () => {
  const extensions = { code: 'BAD_USER_INPUT' };

  it('sends only the message, locations and code of an error', async () => {
    const error = {
      message: 'Why.',
      locations: [{ line: 1, column: 2, source: 'x' }],
      path: ['a'.repeat(1e6)],
      extensions: { ...extensions, stacktrace: ['x'], http: { status: 200, headers: { 'x-y': 'z' } } },
      nodes: ['x'],
    };
    const result = { outcome: 'badInput', message: 'Why.', response: { errors: [error], extensions: { x: 1 } } };
    const { status, headers, body } = await answered(result);
    assert.deepEqual([status, headers['x-y'], body], [400, undefined, { errors: [{ message: 'Why.', locations: [{ line: 1, column: 2 }], extensions }] }]);
  });

  it('sends the first 10 of 11 errors, and of 11 locations', async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => i + 1);
    const locations = eleven.map((line) => ({ line, column: 1 }));
    const { body } = await answered(refused('badInput', eleven.map((n) => ({ message: `${n}`, locations, extensions }))));
    assert.deepEqual(body, { errors: eleven.slice(0, 10).map((n) => ({ message: `${n}`, locations: locations.slice(0, 10), extensions })) });
  });

  it('keeps a message of 500 characters and replaces one of 501', async () => {
    const tooLong = 'The request was refused. The reason is too long to send.';
    for (const [message, sent] of [['é'.repeat(500), 'é'.repeat(500)], ['é'.repeat(501), tooLong], ['😀'.repeat(250), '😀'.repeat(250)], ['😀'.repeat(250) + 'x', tooLong]]) {
      const { body } = await answered(refused('outdated', [{ message, extensions: { code: 'CONFLICT' } }]));
      assert.equal(body.errors[0].message, sent);
    }
  });
});

describe("a result that isn't one", () => {
  const good = [{ message: 'Why.', extensions: { code: 'BAD_USER_INPUT' } }];
  const withError = (error: object) => refused('badInput', [{ ...good[0], ...error }]);
  const malformed: [string, unknown][] = [
    ['nothing', undefined],
    ['null', null],
    ['an unknown outcome', { ...ok(), outcome: 'secret' }],
    ['an outcome execute never gives', refused('unauthenticated', [{ message: 'x', extensions: { code: 'UNAUTHENTICATED' } }])],
    ['ok with no response', { outcome: 'ok', result: null }],
    ['ok with no result', { outcome: 'ok', response: { data: {} } }],
    ['ok with no data', { outcome: 'ok', result: null, response: {} }],
    ['ok with null data', ok(null)],
    ['ok with a list for data', ok([])],
    ['ok with errors too', { outcome: 'ok', result: null, response: { data: {}, errors: good } }],
    ['ok with errors alone', { outcome: 'ok', result: null, response: { errors: good } }],
    ['declaredError with no errors', { outcome: 'declaredError', result: {}, errors: [], response: { data: {} } }],
    ['badInput with data too', { outcome: 'badInput', message: 'x', response: { data: {}, errors: good } }],
    ['badInput with null data', { outcome: 'badInput', message: 'x', response: { data: null, errors: good } }],
    ['badInput with data alone', { outcome: 'badInput', message: 'x', response: { data: { secret: 1 } } }],
    ['badInput with no message', { outcome: 'badInput', response: { errors: good } }],
    ['badInput with an empty list', refused('badInput', [])],
    ['badInput with no list', refused('badInput', { 0: good[0], length: 1 })],
    ['missingScope with no scope', refused('missingScope', [{ message: 'x', extensions: { code: 'FORBIDDEN' } }])],
    ["another outcome's code", refused('notAllowed', good)],
    ['a code that is missing', withError({ extensions: {} })],
    ['no extensions', withError({ extensions: undefined })],
    ['a message that is not a string', withError({ message: { secret: 1 } })],
    ['locations that are no list', withError({ locations: 'secret' })],
    ['a location that is no place', withError({ locations: [{ line: 'secret', column: 1 }] })],
    ['errors never set', refused('badInput', new Array(3))],
    ['an error never set after the first', refused('badInput', Object.assign(new Array(3), good))],
    ['an error never set after the tenth', refused('badInput', Object.assign(new Array(12), Array(10).fill(good[0])))],
    ['locations never set', withError({ locations: new Array(3) })],
    ['a location never set after the first', withError({ locations: Object.assign(new Array(3), [{ line: 1, column: 1 }]) })],
    ['a declared error never set', { outcome: 'declaredError', result: {}, errors: new Array(1), response: { data: {} } }],
  ];
  for (const [label, result] of malformed) {
    it(`${label}: 500, and a rejection`, async () => {
      const { status, body, call } = await answered(result);
      assert.deepEqual([status, body], [500, FAILED]);
      assert.equal(call.state, 'rejected');
      assert.ok(call.error instanceof Error);
      assert.doesNotMatch(String(call.error), /secret/);
    });
  }
});

describe('a failure', () => {
  it('rejects with the very value execute threw, whatever it is, after the 500', async () => {
    for (const thrown of [new Error('secret detail'), 'secret text', undefined, null, Object.freeze({ secret: 1 })]) {
      for (const run of [() => Promise.reject(thrown), () => { throw thrown; }]) {
        fake.run = run;
        const { status, text } = await ask(host.port, DOCUMENT);
        assert.deepEqual([status, JSON.parse(text)], [500, FAILED]);
        const call = host.calls.at(-1)!;
        assert.equal(call.state, 'rejected');
        assert.equal(call.error, thrown);
      }
    }
  });

  it("is a 500 when the answer can't be written as JSON", async () => {
    const thrown = new Error('secret');
    const { status, body, call } = await answered(ok({ a: { toJSON() { throw thrown; } } }));
    assert.deepEqual([status, body, call.error], [500, FAILED, thrown]);
  });

  it('cuts off an answer that had begun, and rejects with what was thrown', async () => {
    fake.run = () => ok({ a: 1 });
    const thrown = { name: 'a value of its own' };
    tamper = (res) => {
      res.end = (() => {
        (res as { flushHeaders(): void }).flushHeaders();
        throw thrown;
      }) as never;
    };
    try {
      const { closed, answers } = await exchange(host.port, request(DOCUMENT));
      assert.deepEqual([closed, answers.length], [true, 0]);
      assert.equal(host.calls.at(-1)!.error, thrown);
      const session = http2.connect(`http://127.0.0.1:${host2.port}`);
      try {
        const cut = await askHttp2(session, JSON.stringify(DOCUMENT));
        assert.equal(cut.text, '');
        assert.equal(host2.calls.at(-1)!.error, thrown);
        tamper = () => {};
        assert.equal((await askHttp2(session, JSON.stringify(DOCUMENT))).status, 200, 'the session goes on');
      } finally {
        session.destroy();
      }
    } finally {
      tamper = () => {};
    }
  });

  it('rejects with the first thing thrown when not even the 500 can be written', async () => {
    fake.run = () => ok();
    const thrown: Error[] = [];
    tamper = (res) => {
      res.writeHead = (() => {
        thrown.push(new Error(`${thrown.length}`));
        throw thrown.at(-1);
      }) as never;
    };
    try {
      assert.deepEqual(await exchange(host.port, request(DOCUMENT)).then(({ raw, closed }) => [raw, closed]), ['', true]);
      assert.equal(host.calls.at(-1)!.error, thrown[0]);
    } finally {
      tamper = () => {};
    }
  });

  it('leaves alone an answer the host gave meanwhile', async () => {
    let response: NodeResponse | undefined;
    tamper = (res) => (response = res);
    try {
      for (const throws of [false, true]) {
        fake.run = () => {
          (response as import('node:http').ServerResponse).writeHead(503, { 'content-length': '4' }).end('late');
          if (throws) throw new Error('x');
          return ok();
        };
        const { answers, closed } = await exchange(host.port, request(DOCUMENT), { count: 1 });
        assert.deepEqual([answers[0]?.status, answers[0]?.text, closed, host.calls.at(-1)!.state], [503, 'late', false, throws ? 'rejected' : 'resolved']);
      }
    } finally {
      tamper = () => {};
    }
  });

  it("isn't a client going away, but is execute rejecting after one has", async () => {
    let finish!: (end: () => unknown) => void;
    fake.run = () => new Promise((resolve) => (finish = (end) => resolve(Promise.resolve().then(end))));
    const session = http2.connect(`http://127.0.0.1:${host2.port}`);
    try {
      for (const [end, state] of [[() => ok(), 'resolved'], [() => { throw 'x'; }, 'rejected']] as const) {
        const before = fake.requests.length;
        await exchange(host.port, request(DOCUMENT), { leaveWhen: () => fake.requests.length > before });
        assert.equal(fake.requests.length, before + 1);
        await until(() => host.connections.at(-1)!.destroyed, 'the connection to close');
        finish(end);
        await until(() => host.calls.at(-1)!.state === state, `handle to be ${state}`);

        const stream = session.request({ ':method': 'POST', ':path': '/graphql', 'content-type': 'application/json' });
        stream.on('error', () => {});
        stream.end(JSON.stringify(DOCUMENT));
        await until(() => fake.requests.length === before + 2, 'the document to run');
        stream.close(http2.constants.NGHTTP2_CANCEL);
        await until(() => (host2.calls.at(-1)!.req as Http2ServerRequest).stream.destroyed, 'the stream to close');
        finish(end);
        await until(() => host2.calls.at(-1)!.state === state, `handle to be ${state} on HTTP/2`);
      }
    } finally {
      session.destroy();
    }
  });
});
