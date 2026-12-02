// What happens on the wire around a refusal: a malformed Host header,
// requests pipelined behind a refusal or arriving after it, the bounded
// discard that gets a refusal to a client still sending its body, and
// `Expect: 100-continue`.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { SERVICE_NAME, calls, createRunner } from '../fixtures/service.ts';
import { exchange, requestHead, serveSurface, testAuthenticate, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';
import { DISCARD_MAX_BYTES, DISCARD_MAX_MS } from '../../src/index.ts';

const MiB = 1024 * 1024;
/** Scheduling slack on top of the one-second bound. */
const SLACK_MS = 300;
const WHOAMI = JSON.stringify({ query: '{ whoami { userId } }' });
const addNote = (body: string) => JSON.stringify({ query: `mutation { addNote(body: ${JSON.stringify(body)}) { id } }` });

/** A full request: head and body. */
function request(headers: Record<string, string>, body = '', method = 'POST'): string {
  return requestHead({ ...headers, 'Content-Length': String(Buffer.byteLength(body)) }, method) + body;
}

describe('the connection around a refusal', () => {
  let http_: Listening;
  const auth = testAuthenticate(SERVICE_NAME);
  const logger = memoryLogger();

  before(async () => {
    http_ = await serveSurface({ runner: await createRunner(), authenticate: auth.authenticate, mode: 'development', logger });
  });
  after(async () => {
    await http_.close();
  });

  /** The server's side of the connection opened after `before` connections. */
  const serverSide = (before: number) => http_.connections[before]!;
  /** The server's side, once it has closed (or after `ms` if it doesn't). */
  const serverClosed = async (before: number, ms = 500) => {
    const side = serverSide(before);
    if (side.closedAt === undefined && !side.socket.destroyed) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        side.socket.once('close', () => {
          clearTimeout(timer);
          setImmediate(resolve);
        });
      });
    }
    await new Promise((resolve) => setImmediate(resolve));
    return side;
  };

  describe('a malformed Host header', () => {
    const hosts = ['a b', '[', 'a:b:c', '%zz', '[::1', 'x/../y'];

    it('is refused like any token-less request, with no stack trace', async () => {
      for (const host of hosts) {
        const result = await exchange(http_.port, [request({}, WHOAMI).replace('Host: 127.0.0.1', `Host: ${host}`)], { halfOpen: false });
        assert.deepEqual(result.statuses, [401], host);
        const body = result.raw.slice(result.raw.indexOf('\r\n\r\n') + 4);
        assert.deepEqual(JSON.parse(body), { errors: [{ message: 'A valid bearer token is required.', extensions: { code: 'UNAUTHENTICATED' } }] }, host);
      }
    });

    it('does not matter to a caller with a valid token, and never shows a stack trace', async () => {
      for (const host of hosts) {
        const result = await exchange(http_.port, [request({ Authorization: 'Bearer member-1', Connection: 'close' }, WHOAMI).replace('Host: 127.0.0.1', `Host: ${host}`)], {
          halfOpen: false,
        });
        assert.deepEqual(result.statuses, [200], host);
        assert.match(result.raw, /"whoami":\{"userId":"/, host);
        assert.doesNotMatch(result.raw, /TypeError|Invalid URL|\n\s+at /, host);
      }
    });
  });

  describe('requests pipelined behind a refusal', () => {
    const refusals: [string, string, number][] = [
      ['no token', request({}, '{}'), 401],
      ['a token check refusal', request({ Authorization: 'Bearer two-tenants' }, '{}'), 400],
      ['a token check failure', request({ Authorization: 'Bearer throws' }, '{}'), 500],
      ['a GET', requestHead({ Authorization: 'Bearer member-1' }, 'GET'), 405],
      ['a text/plain body', request({ Authorization: 'Bearer member-1' }, '{}').replace('Content-Type: application/json', 'Content-Type: text/plain'), 415],
      ['a stated length over the limit', requestHead({ Authorization: 'Bearer member-1', 'Content-Length': String(MiB + 1) }), 413],
    ];

    for (const [label, first, status] of refusals) {
      it(`never runs a write sent in the same packet behind ${label}`, async () => {
        const note = `pipelined behind ${label}`;
        const before = calls.length;
        const second = request({ Authorization: 'Bearer member-1' }, addNote(note));
        const result = await exchange(http_.port, [first + second], { halfOpen: false, waitMs: 2000 });
        // Anything the client sent after the 413's head is the body it announced; the second request is never parsed as one.
        assert.deepEqual(result.statuses, [status]);
        assert.ok(result.closedMs !== null, 'the server closed the connection');
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(calls.slice(before).filter((c) => c.operation === 'addNote').length, 0, 'addNote never ran');
      });
    }

    it('never runs a request that arrives after the refusal, while the connection drains', async () => {
      const before = calls.length;
      const start = http_.connections.length;
      const result = await exchange(http_.port, [request({}, '{}'), 100, request({ Authorization: 'Bearer member-1' }, addNote('after the refusal'))], {
        waitMs: DISCARD_MAX_MS + 1500,
      });
      assert.deepEqual(result.statuses, [401]);
      assert.equal(calls.slice(before).length, 0, 'nothing ran');
      const side = await serverClosed(start);
      assert.ok(side.closedAt !== undefined && side.closedAt - side.openedAt <= DISCARD_MAX_MS + SLACK_MS, 'closed within the second');
    });

    it('still answers pipelined requests in order when none is refused', async () => {
      const result = await exchange(
        http_.port,
        [request({ Authorization: 'Bearer member-1' }, WHOAMI) + request({ Authorization: 'Bearer member-2' }, WHOAMI) + request({}, WHOAMI)],
        { halfOpen: false },
      );
      assert.deepEqual(result.statuses, [200, 200, 401]);
      const bodies = [...result.raw.matchAll(/"userId":"([^"]+)"/g)].map((m) => m[1]);
      assert.deepEqual(bodies, [auth.callers.get('member-1')!.userId, auth.callers.get('member-2')!.userId]);
    });
  });

  describe('getting a refusal to a client that sends its body at once', () => {
    it('delivers the 401 every time, whatever the body size', async () => {
      for (const size of [2000, MiB + 1, 8 * MiB]) {
        const head = requestHead({ 'Content-Length': String(size) });
        const body = Buffer.alloc(size, 'a');
        const statuses: string[] = [];
        for (let i = 0; i < 30; i++) {
          const result = await exchange(http_.port, [head, body], { halfOpen: false });
          statuses.push(result.statuses.join(','));
        }
        assert.deepEqual(statuses, Array(30).fill('401'), `${size} bytes`);
      }
    });

    it('delivers the 413 every time, on the first request of a connection or a later one', async () => {
      const head = requestHead({ Authorization: 'Bearer member-1', 'Content-Length': String(8 * MiB) });
      const body = Buffer.alloc(8 * MiB, 'a');
      for (const [label, parts] of [
        ['first', [head, body]],
        ['second', [request({ Authorization: 'Bearer member-1' }, WHOAMI), 30, head, body]],
      ] as const) {
        const statuses: string[] = [];
        for (let i = 0; i < 30; i++) statuses.push((await exchange(http_.port, [...parts], { halfOpen: false })).statuses.join(','));
        assert.deepEqual(statuses, Array(30).fill(label === 'first' ? '413' : '200,413'), label);
      }
    });
  });

  describe('the bounded discard', () => {
    const cases: [string, string, (string | Buffer)[], number, number][] = [
      // label, head, body sent with it, status, body bytes legitimately read before the refusal
      ['a token-less request', requestHead({ 'Content-Length': String(64 * MiB) }), [], 401, 0],
      ['a stated length over the limit', requestHead({ Authorization: 'Bearer member-1', 'Content-Length': String(64 * MiB) }), [], 413, 0],
      ['a chunked body that crosses the limit', requestHead({ Authorization: 'Bearer member-1', 'Transfer-Encoding': 'chunked' }), [`${(64 * MiB).toString(16)}\r\n`], 413, MiB],
    ];

    for (const [label, head, opening, status, legitimate] of cases) {
      it(`after ${label}: reads at most 1 MiB more, for at most a second, from a client that keeps sending`, async (t) => {
        const start = http_.connections.length;
        const result = await exchange(http_.port, [head, ...opening], { waitMs: DISCARD_MAX_MS + 2000, stream: { chunk: Buffer.alloc(64 * 1024, 'a'), everyMs: 1 } });
        assert.deepEqual(result.statuses, [status]);
        const side = await serverClosed(start);
        assert.ok(side.closedAt !== undefined, 'the server closed the connection');
        const lived = side.closedAt - side.openedAt;
        assert.ok(lived <= DISCARD_MAX_MS + SLACK_MS, `the connection lived ${Math.round(lived)} ms`);
        const read = side.socket.bytesRead - Buffer.byteLength(head) - Buffer.byteLength(opening.join(''));
        t.diagnostic(`read ${read} body bytes; the connection lived ${Math.round(lived)} ms`);
        // One 64 KiB read can carry the body past the limit before the surface sees it.
        assert.ok(read <= legitimate + (legitimate ? 64 * 1024 : 0) + DISCARD_MAX_BYTES, `read ${read} body bytes`);
      });
    }

    it('reads for at most a second from a client that trickles its body', async () => {
      const start = http_.connections.length;
      const result = await exchange(http_.port, [requestHead({ 'Content-Length': String(64 * MiB) })], {
        waitMs: DISCARD_MAX_MS + 2000,
        stream: { chunk: Buffer.alloc(100, 'a'), everyMs: 10 },
      });
      assert.deepEqual(result.statuses, [401]);
      const side = await serverClosed(start);
      assert.ok(side.closedAt !== undefined && side.closedAt - side.openedAt <= DISCARD_MAX_MS + SLACK_MS);
      assert.ok(side.closedAt - side.openedAt >= DISCARD_MAX_MS - 50, 'and keeps it open that long for the answer to arrive');
    });

    it('closes at once when the client closes its side', async () => {
      const result = await exchange(http_.port, [request({}, '{}')], { halfOpen: false });
      assert.deepEqual(result.statuses, [401]);
      assert.ok(result.closedMs !== null && result.closedMs < 500, `closed after ${result.closedMs} ms`);
    });

    it('reads nothing of a body the client holds back until after the answer', async () => {
      const head = requestHead({ 'Content-Length': '100000' });
      const start = http_.connections.length;
      const result = await exchange(http_.port, [head, 1500, Buffer.alloc(100_000, 'a')], { halfOpen: false, waitMs: 2500 });
      assert.deepEqual(result.statuses, [401]);
      assert.equal(serverSide(start).socket.bytesRead, Buffer.byteLength(head));
    });
  });

  describe('Expect: 100-continue', () => {
    it('tells a caller without a valid token nothing but the refusal', async () => {
      for (const token of [undefined, 'two-tenants', 'throws']) {
        const head = requestHead({ ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Length': '500000', Expect: '100-continue' });
        const start = http_.connections.length;
        const result = await exchange(http_.port, [head], { halfOpen: false, waitMs: 1500 });
        assert.equal(result.statuses.length, 1, String(token));
        assert.notEqual(result.statuses[0], 100, String(token));
        assert.doesNotMatch(result.raw, /100 Continue/);
        assert.equal(serverSide(start).socket.bytesRead, Buffer.byteLength(head));
      }
    });

    it('tells a caller with a valid token to go on, then runs its request', async () => {
      const body = addNote('after 100 continue');
      const head = requestHead({ Authorization: 'Bearer member-1', 'Content-Length': String(Buffer.byteLength(body)), Expect: '100-continue', Connection: 'close' });
      const before = calls.length;
      const sent = await sendOnContinue(http_.port, head, body);
      assert.match(sent.raw, /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 /);
      assert.deepEqual(calls.slice(before).map((c) => c.operation), ['addNote']);
    });

    it('sends no go-ahead to a valid token whose request is refused by its headers', async () => {
      for (const [label, head, status] of [
        ['over the limit', requestHead({ Authorization: 'Bearer member-1', 'Content-Length': String(MiB + 1), Expect: '100-continue' }), 413],
        ['not JSON', requestHead({ Authorization: 'Bearer member-1', 'Content-Length': '2', Expect: '100-continue' }).replace('application/json', 'text/plain'), 415],
      ] as const) {
        const result = await exchange(http_.port, [head], { halfOpen: false, waitMs: 1500 });
        assert.deepEqual(result.statuses, [status], label);
      }
    });
  });
});

/** Sends `head`, then `body` once a 100 Continue arrives. Resolves when the server closes the connection. */
function sendOnContinue(port: number, head: string, body: string): Promise<{ raw: string }> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let raw = '';
    let sent = false;
    const done = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ raw });
    };
    const timer = setTimeout(done, 3000);
    socket.on('error', () => {});
    socket.on('close', done);
    socket.on('data', (data) => {
      raw += data.toString('latin1');
      if (!sent && raw.startsWith('HTTP/1.1 100 ')) {
        sent = true;
        socket.write(body);
      }
    });
    socket.on('connect', () => socket.write(head));
  });
}
