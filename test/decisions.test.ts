// What the host hands over with a request: only a caller lets anything run.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { answerGraphqlRefusal, createGraphqlSurface } from '../src/index.ts';
import { ask, askHttp2, chunked, exchange, head, request } from './support/client.ts';
import { REFUSALS, TENANTS, callerDecision, errorBody, fakeRunner, ok } from './support/fakes.ts';
import { serve, until, type Host } from './support/server.ts';

const { caller } = callerDecision();
const throwing = Object.defineProperty({}, 'ok', { get() { throw new Error('secret-in-a-getter'); }, enumerable: true });

const NOT_DECISIONS: [string, unknown][] = [
  ['undefined', undefined],
  ['null', null],
  ['a promise of a caller', Promise.resolve(callerDecision())],
  ['a string', 'secret-text'],
  ['an empty object', {}],
  ['an ok of 1', { ...callerDecision(), ok: 1 }],
  ["an ok of 'true'", { ...callerDecision(), ok: 'true' }],
  ['an ok of 0', { ok: 0, outcome: 'internal' }],
  ['ok without a caller', { ok: true, tenants: TENANTS }],
  ['ok with a null caller', { ok: true, caller: null }],
  ['ok with a caller that is text', { ok: true, caller: 'secret-text' }],
  ['ok with an outcome', { ...callerDecision(), outcome: 'unauthenticated' }],
  ['a caller with ok false', { ok: false, caller }],
  ['an outcome that is not listed', { ok: false, outcome: 'secret-outcome', message: 'No.' }],
  ['an outcome only the runner has', { ok: false, outcome: 'missingScope', message: 'No.' }],
  ['an outcome every object has', { ok: false, outcome: 'constructor', message: 'No.' }],
  ['no message', { ok: false, outcome: 'unauthenticated' }],
  ['a message that is not a string', { ok: false, outcome: 'notAllowed', message: { toString: () => 'secret-text' } }],
  ['one that throws when read', throwing],
];

describe('the decision', () => {
  const fake = fakeRunner();
  const surface = createGraphqlSurface({ runner: fake.runner });
  let decision: unknown;
  let host: Host;
  let host2: Host;
  let session: http2.ClientHttp2Session;
  before(async () => {
    host = await serve((req, res) => surface.handle(req, res, decision as never));
    host2 = await serve((req, res) => surface.handle(req, res, decision as never), 2);
    session = http2.connect(`http://127.0.0.1:${host2.port}`);
  });
  after(async () => {
    session.destroy();
    await host.close();
    await host2.close();
  });

  const messages = new Set<string>();
  for (const [label, given] of NOT_DECISIONS) {
    it(`answers ${label} with a 500, reads and runs nothing, and rejects with the fixed TypeError`, async () => {
      decision = given;
      const headers = { 'content-length': '500000', expect: '100-continue' };
      const { answers, closed, continued } = await exchange(host.port, head(headers) + 'x'.repeat(100));
      assert.deepEqual([answers.length, answers[0]?.status, closed, continued], [1, 500, true, false]);
      assert.deepEqual(JSON.parse(answers[0]!.text), errorBody('Unexpected error.', 'INTERNAL_SERVER_ERROR'));
      const over2 = await askHttp2(session, 'x', headers, false);
      assert.deepEqual([over2.status, over2.continued, over2.resetCode, over2.text], [500, false, 0, answers[0]!.text]);
      for (const call of [host.calls.at(-1)!, host2.calls.at(-1)!]) {
        await until(() => call.state !== 'pending', 'handle to settle');
        assert.equal(call.state, 'rejected');
        const error = call.error as Error;
        assert.ok(error instanceof TypeError);
        assert.deepEqual([error.cause, Object.keys(error)], [undefined, []]);
        assert.doesNotMatch(String(error.stack), /secret-/);
        messages.add(error.message);
        assert.equal(call.takenBeforeAnswer, 0);
      }
      assert.equal(fake.requests.length, 0);
      assert.equal(messages.size, 1);
    });
  }

  for (const [refusal, status, code] of REFUSALS) {
    it(`answers ${refusal.outcome} with a ${status} from the headers alone, and ends the connection or only the stream`, async () => {
      decision = refusal;
      const message = 'message' in refusal ? refusal.message : 'Unexpected error.';
      const waiting = { 'content-length': '500000', expect: '100-continue' };
      const sent = [head(waiting), head({ 'transfer-encoding': 'chunked' }) + chunked('x'.repeat(5000), false).toString()];
      for (const text of sent) {
        const { answers, closed, continued } = await exchange(host.port, text);
        assert.deepEqual([answers.length, answers[0]?.status, closed, continued], [1, status, true, false]);
        assert.deepEqual(JSON.parse(answers[0]!.text), errorBody(message, code));
        assert.equal(answers[0]!.headers.connection, 'close');
        assert.equal(host.calls.at(-1)!.takenBeforeAnswer, 0);
        await until(() => host.calls.at(-1)!.state === 'resolved', 'handle to resolve');
      }
      const over2 = await askHttp2(session, 'x'.repeat(5000), waiting, false);
      assert.deepEqual([over2.status, over2.continued, over2.resetCode, over2.headers.connection], [status, false, 0, undefined]);
      assert.equal(host2.calls.at(-1)!.takenBeforeAnswer, 0);
      decision = callerDecision();
      assert.equal((await askHttp2(session, '{"query":"{ a }"}')).status, 200, 'the session goes on');
      assert.equal(host2.connections.length, 1);
      assert.equal(fake.requests.length, 1);
      fake.requests.length = 0;
    });
  }

  it("runs a caller's document even when the host adds more to the decision", async () => {
    decision = { ...callerDecision(), outcome: undefined, extra: 1 };
    assert.equal((await ask(host.port, { query: '{ a }' })).status, 200);
    fake.requests.length = 0;
  });
});

it('gives execute the very caller object of each request, once, with 100 at once', async () => {
  const fake = fakeRunner(async ({ variables, caller: given }) => {
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
    return ok({ n: variables!.n, userId: given.userId });
  });
  const surface = createGraphqlSurface({ runner: fake.runner });
  const decisions = Array.from({ length: 100 }, (_, i) => {
    const decision = callerDecision(`user-${i}`);
    Object.freeze(decision.caller);
    return decision;
  });
  const host = await serve((req, res) => surface.handle(req, res, decisions[Number(req.headers['x-n'])]!));
  try {
    await Promise.all(
      decisions.map(async (_, n) => {
        const { status, text } = await ask(host.port, { query: '{ a }', variables: { n } }, { 'x-n': String(n) });
        assert.deepEqual([status, JSON.parse(text)], [200, { data: { n, userId: `user-${n}` } }]);
      }),
    );
    assert.equal(fake.requests.length, 100);
    for (const { variables, caller: given } of fake.requests) assert.equal(given, decisions[variables!.n as number]!.caller);
  } finally {
    await host.close();
  }
});

describe('answerGraphqlRefusal', () => {
  let refusal: unknown;
  let host: Host;
  before(async () => void (host = await serve((req, res) => answerGraphqlRefusal(req, res, refusal as never))));
  after(() => host.close());

  const withoutDate = (raw: string) => raw.replace(/^Date: .*\r\n/m, '');

  for (const [given, status, code] of REFUSALS) {
    it(`answers ${given.outcome} with the same bytes whatever the request, and a HEAD without the body`, async () => {
      refusal = given;
      const { raw, answers, closed } = await exchange(host.port, request('{}'));
      const message = 'message' in given ? given.message : 'Unexpected error.';
      assert.deepEqual([answers[0]?.status, closed, JSON.parse(answers[0]!.text)], [status, true, errorBody(message, code)]);
      assert.equal(answers[0]!.headers['www-authenticate'], status === 401 ? 'Bearer' : undefined);
      assert.equal(answers[0]!.headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(answers[0]!.headers['cache-control'], 'no-store');
      for (const tenant of [...TENANTS, 'Acme']) assert.ok(!raw.includes(tenant));
      const others = [
        head({}, 'GET', '/graphql?query={a}'),
        head({}, 'OPTIONS'),
        head({ accept: 'text/html;q=0', 'content-type': 'text/plain', 'content-length': '99999999', expect: '100-continue', authorization: 'Bearer x' }, 'PUT'),
        head({ 'content-encoding': 'gzip', 'transfer-encoding': 'chunked' }),
      ];
      for (const other of others) assert.equal(withoutDate((await exchange(host.port, other)).raw), withoutDate(raw));
      const headOnly = await exchange(host.port, head({}, 'HEAD'), { bodiless: true });
      assert.equal(withoutDate(headOnly.raw), withoutDate(raw).slice(0, withoutDate(raw).indexOf('\r\n\r\n') + 4));
      assert.ok(host.calls.every(({ takenBeforeAnswer, state }) => takenBeforeAnswer === 0 && state === 'resolved'));
    });

    if (given.outcome === 'internal') continue;
    it(`keeps the body of ${given.outcome} within 1 KiB, counted in bytes`, async () => {
      const stock = status === 401 ? 'A valid bearer token is required.' : 'The request was refused.';
      const room = 1024 - Buffer.byteLength(JSON.stringify(errorBody('', code)));
      for (const [message, isKept] of [
        ['x'.repeat(room), true],
        ['x'.repeat(room + 1), false],
        ['é'.repeat(Math.floor(room / 2)), true],
        ['é'.repeat(Math.floor(room / 2) + 1), false],
        ['"'.repeat(Math.floor(room / 2) + 1), false],
        ['\ud800'.repeat(Math.floor(room / 6) + 1), false],
      ] as const) {
        refusal = { ...given, message };
        const { answers } = await exchange(host.port, request('{}'));
        assert.ok(Buffer.byteLength(answers[0]!.text) <= 1024);
        assert.equal(JSON.parse(answers[0]!.text).errors[0].message, isKept ? message : stock);
      }
    });
  }

  it('rejects anything else with a TypeError and answers nothing', async () => {
    for (const [label, given] of [...NOT_DECISIONS, ['a caller', callerDecision()] as const]) {
      refusal = given;
      const before = host.calls.length;
      const { raw, closed } = await exchange(host.port, request('{}'), { leaveWhen: () => host.calls[before]?.state === 'rejected' });
      assert.deepEqual([raw, closed], ['', false], label);
      const { state, error } = host.calls.at(-1)!;
      assert.equal(state, 'rejected', label);
      assert.ok(error instanceof TypeError);
      assert.doesNotMatch(String(error.stack), /secret-/);
    }
  });
});
