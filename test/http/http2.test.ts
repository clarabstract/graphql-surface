// The surface behind Node's HTTP/2 server (cleartext, prior knowledge),
// through its compatibility API, as the host's HTTP/2 listener serves it: a
// refusal ends its own stream, not the session, and carries no Connection
// header.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGraphqlSurface } from '../../src/index.ts';
import { SERVICE_NAME, calls, createRunner } from '../fixtures/service.ts';
import { testAuthenticate } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const KiB = 1024;
const WHOAMI = JSON.stringify({ query: '{ whoami { userId } }' });

interface Answer {
  status: number | undefined;
  headers: http2.IncomingHttpHeaders;
  body: string;
  rstCode: number;
}

/** One POST to /graphql. With `keepSending`, the body is `body` over and over for as long as the stream takes it. */
function call(session: http2.ClientHttp2Session, headers: Record<string, string>, body: string | Buffer, keepSending = false): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ':method': 'POST', ':path': '/graphql', 'content-type': 'application/json', accept: 'application/json', ...headers });
    const answer: Answer = { status: undefined, headers: {}, body: '', rstCode: -1 };
    const timer = setTimeout(() => {
      reject(new Error(`the stream was still open after 3 s (status ${answer.status})`));
      stream.destroy();
    }, 3000);
    stream.on('response', (got) => {
      answer.status = got[':status'];
      answer.headers = got;
    });
    stream.setEncoding('utf8').on('data', (chunk: string) => (answer.body += chunk));
    stream.on('error', reject);
    stream.on('close', () => {
      clearTimeout(timer);
      answer.rstCode = stream.rstCode;
      resolve(answer);
    });
    if (!keepSending) return void stream.end(body);
    const more = () => {
      while (!stream.closed && !stream.destroyed && stream.write(body));
    };
    stream.on('drain', more);
    more();
  });
}

describe('the surface over HTTP/2', () => {
  let server: http2.Http2Server;
  let session: http2.ClientHttp2Session;
  /** Bytes of request bodies the surface has taken from Node, and how many it had when it last began an answer. */
  let taken = 0;
  let takenBeforeAnswer = 0;
  const serverSessions: http2.ServerHttp2Session[] = [];
  const warnings: string[] = [];
  const onWarning = (warning: Error) => warnings.push(warning.message);
  const auth = testAuthenticate(SERVICE_NAME);

  before(async () => {
    const surface = createGraphqlSurface({ runner: await createRunner(), authenticate: auth.authenticate, mode: 'development', maxRequestBodySize: 64 * KiB, logger: memoryLogger() });
    const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
      // What the surface (Yoga included) takes of each body: every chunk read from a request is emitted as 'data'.
      const emit = req.emit.bind(req);
      req.emit = ((event: string, ...args: unknown[]) => {
        if (event === 'data') taken += (args[0] as Buffer).byteLength;
        return emit(event, ...args);
      }) as typeof req.emit;
      const writeHead = res.writeHead.bind(res);
      res.writeHead = ((...args: Parameters<typeof res.writeHead>) => {
        takenBeforeAnswer = taken;
        return writeHead(...args);
      }) as typeof res.writeHead;
      void surface.handle(req, res);
    };
    server = http2.createServer();
    server.on('request', handle as never);
    server.on('checkContinue', handle as never);
    server.on('session', (s) => serverSessions.push(s));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    session = http2.connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    process.on('warning', onWarning);
  });
  after(async () => {
    process.off('warning', onWarning);
    session.destroy();
    for (const s of serverSessions) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('runs a call with a valid token', async () => {
    const answer = await call(session, { authorization: 'Bearer member-1' }, WHOAMI);
    assert.equal(answer.status, 200);
    assert.equal(JSON.parse(answer.body).data.whoami.userId, auth.callers.get('member-1')!.userId);
  });

  it('refuses a caller without a token on its stream alone: no Connection header, a reset, none of the body read first, the session kept', async () => {
    taken = 0;
    const ran = calls.length;
    const answer = await call(session, {}, Buffer.alloc(16 * KiB, 'a'), true);
    assert.equal(answer.status, 401);
    assert.equal(answer.headers['connection'], undefined);
    assert.deepEqual(JSON.parse(answer.body), { errors: [{ message: 'A valid bearer token is required.', extensions: { code: 'UNAUTHENTICATED' } }] });
    assert.equal(answer.rstCode, http2.constants.NGHTTP2_NO_ERROR);
    assert.equal(takenBeforeAnswer, 0, 'none of the body was read before the refusal');
    assert.ok(taken <= 128 * KiB, `${taken} bytes were read and dropped after it: no more than was already on its way`);
    assert.equal(calls.length, ran, 'nothing ran');
    assert.equal(session.closed || session.destroyed, false);
    assert.equal((await call(session, { authorization: 'Bearer member-1' }, WHOAMI)).status, 200, 'the next call on the session is served');
    assert.equal(serverSessions.length, 1);
  });

  it('refuses a body over the limit, with or without a stated length, and ends its stream', async () => {
    const ran = calls.length;
    const stated = await call(session, { authorization: 'Bearer member-1', 'content-length': String(1024 * KiB) }, Buffer.alloc(16 * KiB, 'a'), true);
    assert.deepEqual([stated.status, stated.rstCode, stated.headers['connection']], [413, 0, undefined]);
    taken = 0;
    const unstated = await call(session, { authorization: 'Bearer member-1' }, Buffer.alloc(16 * KiB, 'a'), true);
    assert.deepEqual([unstated.status, unstated.rstCode, unstated.headers['connection']], [413, 0, undefined]);
    assert.ok(taken <= 256 * KiB, `read ${taken} bytes of a body with no end: the limit and what was on its way`);
    assert.equal(calls.length, ran, 'nothing ran');
    assert.equal((await call(session, { authorization: 'Bearer member-1' }, WHOAMI)).status, 200);
  });

  it('gave Node no connection-specific header to warn about', async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(warnings, []);
  });
});
