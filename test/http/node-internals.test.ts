// What the connection handling relies on in Node itself, pinned on a plain
// Node server, so that a Node release that changes it fails here rather
// than silently turning the discard (or the 100-continue rule) off.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { assertConnectionInternals, closeConnectionAfterAnswer } from '../../src/index.ts';
import { exchange, listen } from '../support/http.ts';

const REQUEST = 'GET / HTTP/1.1\r\nHost: x\r\n\r\n';

describe('what the connection handling relies on in Node', () => {
  it("calls the socket's destroySoon once an answer that closes the connection is written", async () => {
    let called = false;
    const http_ = await listen(
      http.createServer((req, res) => {
        const socket = req.socket as net.Socket & { destroySoon(): void };
        const original = socket.destroySoon;
        socket.destroySoon = function (this: net.Socket) {
          called = true;
          original.call(this);
        };
        res.writeHead(401, { connection: 'close', 'content-length': '0' }).end();
      }),
    );
    try {
      const result = await exchange(http_.port, [REQUEST], { halfOpen: false, waitMs: 1000 });
      assert.deepEqual(result.statuses, [401]);
      assert.equal(called, true);
    } finally {
      await http_.close();
    }
  });

  it('marks its own 100 Continue in the response’s _sent100', async () => {
    let sent100: unknown;
    let before: unknown;
    // No checkContinue listener: Node answers 100 itself, then emits request.
    const http_ = await listen(
      http.createServer((req, res) => {
        sent100 = (res as { _sent100?: unknown })._sent100;
        res.writeHead(204, { connection: 'close' }).end();
      }),
    );
    before = (new http.ServerResponse(new http.IncomingMessage(new net.Socket())) as { _sent100?: unknown })._sent100;
    try {
      await exchange(http_.port, ['POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nExpect: 100-continue\r\n\r\n'], { halfOpen: false, waitMs: 1000 });
      assert.equal(before, false);
      assert.equal(sent100, true);
    } finally {
      await http_.close();
    }
  });

  it('stops parsing a connection once the refusal takes the socket from its parser, while the bytes are still read', async () => {
    let requests = 0;
    const http_ = await listen(
      http.createServer((req, res) => {
        requests++;
        closeConnectionAfterAnswer(req);
        res.writeHead(401, { connection: 'close', 'content-length': '0' }).end();
      }),
    );
    try {
      // The second request goes once the answer to the first is back, so it comes in a read of its own.
      const later = REQUEST.repeat(50);
      const result = await exchange(http_.port, [REQUEST, 200, later], { waitMs: 1500 });
      assert.deepEqual(result.statuses, [401]);
      assert.equal(requests, 1, 'no request was framed after the refusal');
      assert.equal(http_.connections[0]!.socket.bytesRead, REQUEST.length + later.length, 'what came after was read and thrown away');
      assert.equal(http_.connections[0]!.requests, 1);
    } finally {
      await http_.close();
    }
  });

  it('passes the self-check on this Node, and fails it loudly without destroySoon', () => {
    assertConnectionInternals();
    const prototype = net.Socket.prototype as { destroySoon?: unknown };
    const original = prototype.destroySoon;
    try {
      prototype.destroySoon = undefined;
      assert.throws(() => assertConnectionInternals(), /destroySoon/);
    } finally {
      prototype.destroySoon = original;
    }
    assertConnectionInternals();
  });
});
