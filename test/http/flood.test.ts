// What one caller without a token can cost the server by sending more than
// one request's worth on a connection: requests pipelined behind a refusal
// or behind a token check that is still running, and a chunked body in tiny
// chunks. Each test measures the requests Node's parser framed, the
// event-loop delay and how long the connection lived. The bounds are
// generous (the defect they guard against costs seconds), so they don't
// flake on a slow machine.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { AuthenticateResult, RequestHeaders } from 'jwt-tenant-auth';
import { SERVICE_NAME, createRunner } from '../fixtures/service.ts';
import { exchange, requestHead, serveSurface, testAuthenticate, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';
import { DISCARD_MAX_BYTES, DISCARD_MAX_MS, MAX_WAITING_REQUESTS } from '../../src/index.ts';

/** Scheduling slack on top of the one-second bound. */
const SLACK_MS = 300;
/** The most the event loop may stall while one connection floods. */
const MAX_LOOP_DELAY_MS = 200;
/** One socket read: Node reads at most 64 KiB at a time. */
const READ_BYTES = 64 * 1024;
/** How long the token check takes for the `slow-*` tokens. */
const SLOW_CHECK_MS = 1500;

const PIPELINED = 'GET /graphql HTTP/1.1\r\nHost: x\r\n\r\n';
/** The most requests one socket read can carry. */
const MAX_REQUESTS_PER_READ = Math.ceil(READ_BYTES / PIPELINED.length);
const TINY_CHUNK = '1\r\na\r\n';
const fill = (unit: string) => Buffer.from(unit.repeat(Math.floor(READ_BYTES / unit.length)));

/** Records the longest stall of the event loop while `work` runs. */
async function loopDelayDuring<T>(work: () => Promise<T>): Promise<{ result: T; maxDelayMs: number }> {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  try {
    const result = await work();
    return { result, maxDelayMs: histogram.max / 1e6 };
  } finally {
    histogram.disable();
  }
}

/** Collects every warning the process emits while the tests run (MaxListenersExceededWarning included). */
function collectWarnings() {
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => warnings.push(warning);
  process.on('warning', onWarning);
  return { warnings, stop: () => process.off('warning', onWarning) };
}

interface Flood {
  raw: string;
  statuses: number[];
  /** Milliseconds from connecting until the connection closed, or null. */
  closedMs: number | null;
}

/**
 * Sends `first`, then (once an answer arrives, if `afterAnswer`) writes
 * `filler` as fast as the server takes it, for `ms` or until the
 * connection closes. Keeps its own side open after the server's FIN, as an
 * attacker would.
 */
function flood(port: number, first: string, filler: Buffer, options: { afterAnswer: boolean; ms?: number }): Promise<Flood> {
  const { afterAnswer, ms = DISCARD_MAX_MS + 1500 } = options;
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    const start = performance.now();
    let raw = '';
    let closedMs: number | null = null;
    let pumping = false;
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ raw, statuses: [...raw.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((m) => Number(m[1])), closedMs });
    };
    const timer = setTimeout(finish, ms);
    const pump = () => {
      while (!socket.destroyed && socket.writable && performance.now() - start < ms) {
        if (!socket.write(filler, () => {})) {
          socket.once('drain', pump);
          return;
        }
      }
    };
    const startPumping = () => {
      if (pumping) return;
      pumping = true;
      pump();
    };
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      raw += chunk.toString('latin1');
      if (afterAnswer) startPumping();
    });
    socket.on('close', () => {
      closedMs = performance.now() - start;
      finish();
    });
    socket.on('connect', () => {
      socket.write(first, () => {});
      if (!afterAnswer) startPumping();
    });
  });
}

describe('a flood on one connection', () => {
  let http_: Listening;
  const auth = testAuthenticate(SERVICE_NAME);
  const logger = memoryLogger();
  const warnings = collectWarnings();

  /** The test token check, with `slow-refused` and `slow-member-1` taking `SLOW_CHECK_MS`. */
  const authenticate = async (headers: RequestHeaders): Promise<AuthenticateResult> => {
    const token = /^Bearer (\S+)$/.exec(headers.get('authorization') ?? '')?.[1];
    if (token?.startsWith('slow-')) {
      await new Promise((resolve) => setTimeout(resolve, SLOW_CHECK_MS));
      if (token === 'slow-refused') return { ok: false, outcome: 'unauthenticated', message: 'A valid bearer token is required.' };
      return { ok: true, caller: auth.callers.get(token.slice('slow-'.length))! };
    }
    return auth.authenticate(headers);
  };

  before(async () => {
    http_ = await serveSurface({ runner: await createRunner(), authenticate, mode: 'development', logger });
  });
  after(async () => {
    warnings.stop();
    await http_.close();
  });

  const serverClosed = async (index: number, ms = 3000) => {
    const side = http_.connections[index]!;
    if (side.closedAt === undefined) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        side.socket.once('close', () => {
          clearTimeout(timer);
          setImmediate(resolve);
        });
      });
    }
    return side;
  };

  const tokenless = `${requestHead({ 'Content-Length': '0' })}`;

  describe('after a refusal', () => {
    it('parses none of the requests pipelined after it, and stays within the second and the MiB', async () => {
      const start = http_.connections.length;
      const { result, maxDelayMs } = await loopDelayDuring(async () => {
        const sent = await flood(http_.port, tokenless, fill(PIPELINED), { afterAnswer: true });
        return { sent, side: await serverClosed(start) };
      });
      const { sent, side } = result;
      assert.deepEqual(sent.statuses, [401]);
      assert.equal(side.requests, 1, `the server framed ${side.requests - 1} requests after the refusal`);
      assert.ok(maxDelayMs < MAX_LOOP_DELAY_MS, `the event loop stalled for ${Math.round(maxDelayMs)} ms`);
      assert.ok(side.closedAt !== undefined, 'the server closed the connection');
      const lived = side.closedAt - side.openedAt;
      assert.ok(lived <= DISCARD_MAX_MS + SLACK_MS, `the connection lived ${Math.round(lived)} ms`);
      const read = side.socket.bytesRead - Buffer.byteLength(tokenless);
      assert.ok(read <= DISCARD_MAX_BYTES, `read ${read} bytes after the refusal`);
    });

    it('costs no more with twenty such connections at once', async () => {
      const start = http_.connections.length;
      const { result, maxDelayMs } = await loopDelayDuring(async () => {
        const sent = await Promise.all(Array.from({ length: 20 }, () => flood(http_.port, tokenless, fill(PIPELINED), { afterAnswer: true })));
        const sides = await Promise.all(sent.map((_, i) => serverClosed(start + i)));
        return { sent, sides };
      });
      assert.deepEqual(
        result.sent.map((s) => s.statuses.join(',')),
        Array(20).fill('401'),
      );
      const framed = result.sides.reduce((sum, side) => sum + side.requests, 0);
      assert.equal(framed, 20, `the server framed ${framed - 20} requests after the refusals`);
      assert.ok(maxDelayMs < MAX_LOOP_DELAY_MS * 2, `the event loop stalled for ${Math.round(maxDelayMs)} ms`);
      for (const side of result.sides) {
        assert.ok(side.closedAt !== undefined && side.closedAt - side.openedAt <= DISCARD_MAX_MS + SLACK_MS * 2, 'each closed within the second');
      }
    });

    it('treats a chunked body in tiny chunks as raw bytes, at no cost per chunk', async () => {
      const head = requestHead({ 'Transfer-Encoding': 'chunked' });
      const start = http_.connections.length;
      const { result, maxDelayMs } = await loopDelayDuring(async () => {
        const sent = await Promise.all(Array.from({ length: 10 }, () => flood(http_.port, head, fill(TINY_CHUNK), { afterAnswer: true })));
        const sides = await Promise.all(sent.map((_, i) => serverClosed(start + i)));
        return { sent, sides };
      });
      assert.deepEqual(
        result.sent.map((s) => s.statuses.join(',')),
        Array(10).fill('401'),
      );
      assert.ok(maxDelayMs < MAX_LOOP_DELAY_MS, `the event loop stalled for ${Math.round(maxDelayMs)} ms`);
      for (const side of result.sides) {
        assert.ok(side.closedAt !== undefined && side.closedAt - side.openedAt <= DISCARD_MAX_MS + SLACK_MS, 'each closed within the second');
        assert.ok(side.socket.bytesRead - Buffer.byteLength(head) <= DISCARD_MAX_BYTES);
      }
    });
  });

  describe('in the same packets as the refused request', () => {
    it('drops the connection once too many wait, framing no more than one read of requests', async () => {
      const start = http_.connections.length;
      const { result, maxDelayMs } = await loopDelayDuring(async () => {
        const sent = await flood(http_.port, tokenless, fill(PIPELINED), { afterAnswer: false });
        return { sent, side: await serverClosed(start) };
      });
      const { side } = result;
      assert.ok(side.closedAt !== undefined, 'the server closed the connection');
      assert.ok(side.closedAt - side.openedAt <= DISCARD_MAX_MS + SLACK_MS, `the connection lived ${Math.round(side.closedAt - side.openedAt)} ms`);
      assert.ok(side.requests <= 1 + 2 * MAX_REQUESTS_PER_READ, `the server framed ${side.requests} requests`);
      assert.ok(maxDelayMs < MAX_LOOP_DELAY_MS, `the event loop stalled for ${Math.round(maxDelayMs)} ms`);
    });
  });

  describe('behind a token check that is still running', () => {
    it('drops the connection at once, long before the check ends, framing no more than one read of requests', async () => {
      const head = requestHead({ Authorization: 'Bearer slow-refused', 'Content-Length': '0' });
      const start = http_.connections.length;
      const { result, maxDelayMs } = await loopDelayDuring(async () => {
        const sent = await flood(http_.port, head, fill(PIPELINED), { afterAnswer: false, ms: SLOW_CHECK_MS + 1000 });
        return { sent, side: await serverClosed(start, SLOW_CHECK_MS + 2000) };
      });
      const { sent, side } = result;
      assert.ok(side.closedAt !== undefined, 'the server closed the connection');
      const lived = side.closedAt - side.openedAt;
      assert.ok(lived < SLOW_CHECK_MS / 2, `the connection lived ${Math.round(lived)} ms, while the token check takes ${SLOW_CHECK_MS} ms`);
      assert.ok(side.requests <= 1 + 2 * MAX_REQUESTS_PER_READ, `the server framed ${side.requests} requests`);
      assert.deepEqual(sent.statuses, [], 'nothing was answered');
      assert.ok(maxDelayMs < MAX_LOOP_DELAY_MS, `the event loop stalled for ${Math.round(maxDelayMs)} ms`);
      // Let the slow check finish against the closed connection.
      await new Promise((resolve) => setTimeout(resolve, SLOW_CHECK_MS));
    });

    it(`lets ${MAX_WAITING_REQUESTS} requests wait behind it, and answers them all in order`, async () => {
      const first = requestHead({ Authorization: 'Bearer slow-member-1', 'Content-Length': String(Buffer.byteLength('{"query":"{ whoami { userId } }"}')) }) + '{"query":"{ whoami { userId } }"}';
      const behind = Array.from({ length: MAX_WAITING_REQUESTS }, (_, i) => {
        const body = '{"query":"{ whoami { userId } }"}';
        const headers: Record<string, string> = { Authorization: 'Bearer member-2', 'Content-Length': String(Buffer.byteLength(body)) };
        if (i === MAX_WAITING_REQUESTS - 1) headers['Connection'] = 'close';
        return requestHead(headers) + body;
      });
      const result = await exchange(http_.port, [first + behind.join('')], { halfOpen: false, waitMs: SLOW_CHECK_MS + 3000 });
      assert.deepEqual(result.statuses, Array(1 + MAX_WAITING_REQUESTS).fill(200));
      const users = [...result.raw.matchAll(/"userId":"([^"]+)"/g)].map((m) => m[1]);
      assert.deepEqual(users, [auth.callers.get('member-1')!.userId, ...Array(MAX_WAITING_REQUESTS).fill(auth.callers.get('member-2')!.userId)]);
    });

    it(`drops the connection, unanswered, when ${MAX_WAITING_REQUESTS + 1} wait`, async () => {
      const start = http_.connections.length;
      const first = requestHead({ Authorization: 'Bearer slow-member-1', 'Content-Length': '2' }) + '{}';
      const behind = requestHead({ Authorization: 'Bearer member-2', 'Content-Length': '2' }) + '{}';
      const result = await exchange(http_.port, [first + behind.repeat(MAX_WAITING_REQUESTS + 1)], { halfOpen: false, waitMs: SLOW_CHECK_MS + 1000 });
      assert.deepEqual(result.statuses, []);
      const side = await serverClosed(start);
      assert.ok(side.closedAt !== undefined && side.closedAt - side.openedAt < SLOW_CHECK_MS / 2, 'dropped at once');
      await new Promise((resolve) => setTimeout(resolve, SLOW_CHECK_MS));
    });

    it('keeps one close listener per connection, however many requests wait', async () => {
      const start = http_.connections.length;
      const first = requestHead({ Authorization: 'Bearer slow-member-1', 'Content-Length': '2' }) + '{}';
      const behind = requestHead({ Authorization: 'Bearer member-2', 'Content-Length': '2' }) + '{}';
      const pending = exchange(http_.port, [first + behind.repeat(MAX_WAITING_REQUESTS)], { halfOpen: false, waitMs: SLOW_CHECK_MS + 2000 });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const side = http_.connections[start]!;
      assert.equal(side.requests, 1 + MAX_WAITING_REQUESTS);
      // Node's own, the test's, the active response's and the surface's one.
      assert.ok(side.socket.listenerCount('close') <= 5, `${side.socket.listenerCount('close')} close listeners`);
      await pending;
    });
  });

  it('never warned about too many listeners', () => {
    assert.deepEqual(
      warnings.warnings.filter((w) => w.name === 'MaxListenersExceededWarning').map((w) => w.message),
      [],
    );
  });
});
