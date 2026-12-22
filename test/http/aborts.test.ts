// A client that goes away at any stage must cost the server nothing: no
// unhandled rejection (which ends the process), and the next request answers.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { SERVICE_NAME, createRunner } from '../fixtures/service.ts';
import http from 'node:http';
import { createGraphqlSurface } from '../../src/index.ts';
import { chunk, listen, post, requestHead, testAuthenticate, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const unhandled: unknown[] = [];
const record = (reason: unknown) => unhandled.push(reason);

/** Sends `head` and `body`, then destroys the socket after `closeAfterMs`. */
function sendAndAbort(port: number, head: string, body: Buffer | string = '', closeAfterMs = 50): Promise<void> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.on('connect', () => {
      socket.write(head);
      if (body.length) socket.write(body);
      setTimeout(() => {
        socket.destroy();
        resolve();
      }, closeAfterMs);
    });
  });
}

const settle = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));

describe('clients that disconnect', () => {
  let http_: Listening;
  const logger = memoryLogger();
  const auth = testAuthenticate(SERVICE_NAME);
  let pending = 0;
  const slowAuthenticate: typeof auth.authenticate = async (headers) => {
    if (headers.get('authorization') === 'Bearer slow') {
      await settle(200);
      return auth.authenticate(new Headers({ authorization: 'Bearer member-1' }));
    }
    return auth.authenticate(headers);
  };

  before(async () => {
    process.on('unhandledRejection', record);
    const surface = createGraphqlSurface({ runner: await createRunner(), tokenCheck: { authenticate: slowAuthenticate }, mode: 'development', logger });
    // Counts handle() calls that haven't settled, to show an aborted request's work ends.
    const server = http.createServer((req, res) => {
      pending++;
      void Promise.resolve(surface.handle(req, res)).finally(() => pending--);
    });
    http_ = await listen(server);
  });
  after(async () => {
    process.off('unhandledRejection', record);
    await http_.close();
  });

  const stillServes = async () => {
    const { status, body } = await post(http_.url, 'member-1', { query: '{ whoami { userId } }' });
    assert.equal(status, 200);
    assert.equal(body.data.whoami.userId, auth.callers.get('member-1')!.userId);
  };

  const cases: [string, string, Buffer | string][] = [
    ['a stated length, no body sent', requestHead({ Authorization: 'Bearer member-1', 'Content-Length': '500' }), ''],
    ['a stated length, part of the body sent', requestHead({ Authorization: 'Bearer member-1', 'Content-Length': '500' }), '{"query":"{ who'],
    ['a chunked body, part sent', requestHead({ Authorization: 'Bearer member-1', 'Transfer-Encoding': 'chunked' }), chunk('{"query":"{ who', false)],
    ['a chunked body, a partial chunk sent', requestHead({ Authorization: 'Bearer member-1', 'Transfer-Encoding': 'chunked' }), '40\r\n{"query"'],
    ['during authenticate', requestHead({ Authorization: 'Bearer slow', 'Content-Length': '500' }), '{"query"'],
    ['without a token, mid-body', requestHead({ 'Content-Length': '500' }), '{"query"'],
  ];
  for (const [label, head, body] of cases) {
    it(`survives ${label}, and answers the next request`, async () => {
      await sendAndAbort(http_.port, head, body);
      await settle(label === 'during authenticate' ? 400 : 100);
      assert.deepEqual(unhandled, []);
      await stillServes();
    });
  }

  it('survives a client that goes away while its document runs or its answer is written', async () => {
    const body = JSON.stringify({ query: '{ whoami { userId } }' });
    for (let i = 0; i < 20; i++) {
      // whoami waits up to 15 ms inside the runner, so these close mid-execution.
      await sendAndAbort(http_.port, requestHead({ Authorization: 'Bearer member-1', 'Content-Length': String(body.length) }), body, i % 5);
    }
    await settle(200);
    assert.deepEqual(unhandled, []);
    await stillServes();
  });

  it('settles every aborted request: none left pending, no growth over 300 aborts', async (t) => {
    const head = requestHead({ Authorization: 'Bearer member-1', 'Content-Length': '500' });
    const round = async (n: number) => {
      http_.sockets.length = 0;
      for (let i = 0; i < n; i++) await sendAndAbort(http_.port, head, '{"query"', 5);
      await settle(300);
      // Every connection the server saw is closed again; then drop the test's own references to them.
      assert.equal(http_.sockets.filter((s) => !s.destroyed).length, 0);
      http_.sockets.length = 0;
    };
    await round(50); // warm up
    globalThis.gc?.();
    const before = { heap: process.memoryUsage().heapUsed, handles: (process as any).getActiveResourcesInfo().length };
    await round(300);
    globalThis.gc?.();
    const after = { heap: process.memoryUsage().heapUsed, handles: (process as any).getActiveResourcesInfo().length };
    t.diagnostic(`after 300 aborts: pending ${pending}, active resources ${before.handles} -> ${after.handles}, heap ${before.heap} -> ${after.heap}, log entries ${logger.entries.length}`);
    assert.deepEqual(unhandled, []);
    assert.equal(pending, 0, 'every aborted request settled');
    assert.ok(after.handles <= before.handles + 2, `active resources grew from ${before.handles} to ${after.handles}`);
    if (globalThis.gc) assert.ok(after.heap - before.heap < 2 * 1024 * 1024, `heap grew by ${after.heap - before.heap} bytes`);
    await stillServes();
  });
});
