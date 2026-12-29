// Requests that share a connection, and clients that go away.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import type { NodeRequest, NodeResponse } from 'node-http-refusal';
import { answerGraphqlRefusal, createGraphqlSurface, type GraphqlHostDecision } from '../src/index.ts';
import { chunked, exchange, head, request } from './support/client.ts';
import { REFUSALS, callerDecision, fakeRunner, ok } from './support/fakes.ts';
import { pause, serve, until, type Host } from './support/server.ts';

const [[UNAUTHENTICATED]] = REFUSALS as [(typeof REFUSALS)[0]];
const numbered = (n: number, headers = {}) => request({ query: `{ a${n} }` }, headers);
const WRITE = request({ query: 'mutation { write }' });

const fake = fakeRunner();
const surface = createGraphqlSurface({ runner: fake.runner });
let host: Host;
/** Lets the host hand over the requests it holds, as a slow token check would once it is done. */
let handOver: () => void;
/** The decision is the one the `x-decision` header names. A request with `x-held` is held until `handOver`. */
beforeEach(async () => {
  fake.requests.length = 0;
  fake.run = () => ok();
  const held = new Promise<void>((resolve) => (handOver = resolve));
  host = await serve(async (req, res) => {
    if (req.headers['x-held']) await held;
    return decide(req, res);
  });
});
afterEach(() => host.close());

function decide(req: NodeRequest, res: NodeResponse): Promise<void> {
  switch (req.headers['x-decision']) {
    case 'refusal':
      return answerGraphqlRefusal(req, res, UNAUTHENTICATED as never);
    case 'unauthenticated':
      return surface.handle(req, res, UNAUTHENTICATED);
    case 'nonsense':
      return surface.handle(req, res, {} as GraphqlHostDecision);
    default:
      return surface.handle(req, res, callerDecision());
  }
}

const documents = () => fake.requests.map(({ document }) => document);
const states = () => host.calls.map(({ state }) => state);
/** When `count` requests have reached the host. */
const received = (count: number) => () => host.calls.length >= count;
const lastClosed = () => until(() => host.connections.at(-1)!.destroyed, 'the server to see the connection close');

/** A document that runs until `finish`. */
function runUntilFinished(): () => void {
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  fake.run = () => finished.then(() => ok());
  return finish;
}

describe('requests sent behind another', () => {
  const refusals: [string, string, number][] = [
    ['a refusal of the token', request('{}', { 'x-decision': 'unauthenticated' }), 401],
    ['answerGraphqlRefusal', request('{}', { 'x-decision': 'refusal' }), 401],
    ['something that is no decision', request('{}', { 'x-decision': 'nonsense' }), 500],
    ['a GET', head({}, 'GET'), 405],
    ['text/plain', request('{}', { 'content-type': 'text/plain' }), 415],
    ['an Accept that rules out JSON', request('{}', { accept: 'text/html' }), 406],
  ];
  for (const [label, first, status] of refusals) {
    it(`never runs a write behind ${label}, and its promise stays unsettled`, async () => {
      // The third is a refusal of the host's, which waits its turn like any other; the last two are handed over once the connection has closed.
      const behind = [WRITE, request('{}', { 'x-decision': 'refusal' }), request({ query: 'mutation { late }' }, { 'x-held': '1' }), request('{}', { 'x-decision': 'refusal', 'x-held': '1' })];
      const { answers, closed } = await exchange(host.port, first + behind.join(''));
      assert.deepEqual([answers.map((answer) => answer.status), closed], [[status], true]);
      assert.equal(host.calls.length, 5, 'Node had read them all');
      await lastClosed();
      handOver();
      await pause(50);
      assert.deepEqual(states().slice(1), Array(4).fill('pending'));
      assert.notEqual(states()[0], 'pending');
      assert.deepEqual(documents(), []);
    });
  }

  it('answers 8 that wait, in order', async () => {
    fake.run = async ({ document }) => {
      await pause(document === '{ a0 }' ? 60 : Math.random() * 5);
      return ok({ document });
    };
    const { answers, closed } = await exchange(host.port, Array.from({ length: 9 }, (_, n) => numbered(n)).join(''), { count: 9 });
    const expected = Array.from({ length: 9 }, (_, n) => `{ a${n} }`);
    assert.deepEqual(answers.map(({ text }) => JSON.parse(text).data.document), expected);
    assert.deepEqual([documents(), closed, states()], [expected, false, Array(9).fill('resolved')]);
  });

  for (const ninth of [{}, { 'x-decision': 'refusal' }]) {
    it(`closes the connection unanswered at a ninth${'x-decision' in ninth ? ' refused by the host' : ''}, whose promise resolves`, async () => {
      const finish = runUntilFinished();
      const { raw, closed } = await exchange(host.port, Array.from({ length: 10 }, (_, n) => numbered(n, n === 9 ? ninth : {})).join(''));
      assert.deepEqual([raw, closed], ['', true]);
      finish();
      await until(() => states()[0] === 'resolved', 'the first to resolve');
      assert.deepEqual(states(), ['resolved', ...Array(8).fill('pending'), 'resolved']);
      assert.deepEqual(documents(), ['{ a0 }']);
    });
  }

  it('never looks at one whose client goes away first', async () => {
    const finish = runUntilFinished();
    await exchange(host.port, numbered(0) + WRITE + request('{}', { 'x-decision': 'refusal' }), { leaveWhen: received(3) });
    await lastClosed();
    finish();
    await until(() => states()[0] === 'resolved', 'the first to resolve');
    await pause(50);
    assert.deepEqual([states(), documents()], [['resolved', 'pending', 'pending'], ['{ a0 }']]);
  });

  it('never looks at one handed over, behind a document still running, after its client left', async () => {
    const finish = runUntilFinished();
    const behind = [request({ query: 'mutation { late }' }, { 'x-held': '1' }), request('{}', { 'x-decision': 'refusal', 'x-held': '1' })];
    await exchange(host.port, numbered(0) + behind.join(''), { leaveWhen: received(3) });
    await lastClosed();
    handOver();
    await pause(50);
    assert.deepEqual(states(), ['pending', 'pending', 'pending']);
    finish();
    await until(() => states()[0] === 'resolved', 'the first to resolve');
    await pause(50);
    assert.deepEqual([states(), documents()], [['resolved', 'pending', 'pending'], ['{ a0 }']]);
  });

  it('resolves for one in its turn whose client left before the host handed it over', async () => {
    await exchange(host.port, request({ query: '{ a }' }, { 'x-held': '1' }), { leaveWhen: received(1) });
    await exchange(host.port, request('{}', { 'x-decision': 'refusal', 'x-held': '1' }), { leaveWhen: received(2) });
    await until(() => host.connections.every((socket) => socket.destroyed), 'the server to see both leave');
    handOver();
    await until(() => states().every((state) => state === 'resolved'), 'both to resolve');
    assert.deepEqual(documents(), []);
  });
});

it('leaves nothing pending after 300 clients that went away', async () => {
  fake.run = () => pause(Math.random() * 10).then(() => ok());
  const aborts: ((id: { 'x-id': string }) => (string | Buffer)[])[] = [
    (id) => [head({ ...id, 'content-length': '500' })],
    (id) => [head({ ...id, 'content-length': '500' }), '{"query"'],
    (id) => [head({ ...id, 'transfer-encoding': 'chunked' }), chunked('{"query"', false)],
    (id) => [head({ ...id, 'transfer-encoding': 'chunked' }), '40\r\n{"q'],
    (id) => [numbered(1, id)],
    (id) => [head({ ...id, 'content-length': '500', 'x-decision': 'unauthenticated' }), '{'],
  ];
  /** Leaves 0 to 6 ms after the request reached the host. */
  const abort = async (n: number) => {
    const id = { 'x-id': String(n) };
    const socket = net.connect(host.port, '127.0.0.1');
    socket.on('error', () => {});
    for (const part of aborts[n % aborts.length]!(id)) socket.write(part);
    await until(() => host.calls.some(({ req }) => req.headers['x-id'] === id['x-id']), 'the request to reach the host');
    await pause(n % 7);
    socket.destroy();
  };
  for (let round = 0; round < 10; round++) await Promise.all(Array.from({ length: 30 }, (_, i) => abort(round * 30 + i)));
  await until(() => host.connections.length === 300 && host.connections.every((socket) => socket.destroyed), 'every connection to close');
  await until(() => !states().includes('pending'), 'every promise to settle');
  assert.equal(host.calls.length, 300);
  assert.deepEqual(new Set(states()), new Set(['resolved']));
  assert.equal((await exchange(host.port, numbered(2), { count: 1 })).answers[0]?.status, 200);
});
