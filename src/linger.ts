import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

/** How much of an unread body is discarded, and for how long, before a closing connection is dropped. */
export const LINGER_MAX_BYTES = 64 * 1024;
export const LINGER_MAX_MS = 1000;

const lingering = new WeakSet<Socket>();

/**
 * Makes a `Connection: close` answer on this request's socket reach a client
 * that is still sending its body. Node closes such a socket as soon as the
 * answer is written; with the client's bytes still unread, the close becomes
 * a reset, and the client often loses the answer. Instead the socket sends its
 * FIN, keeps discarding what arrives (Node's parser drops body bytes once the
 * request is resumed; nothing is parsed as GraphQL) up to `LINGER_MAX_BYTES`
 * or `LINGER_MAX_MS`, whichever comes first, then closes.
 *
 * Only for authenticated requests: a caller without a valid token gets no
 * byte of its body read.
 */
export function lingerOnClose(req: IncomingMessage | undefined): void {
  const socket = req?.socket;
  if (!socket || lingering.has(socket) || typeof (socket as { destroySoon?: unknown }).destroySoon !== 'function') return;
  lingering.add(socket);
  const target = socket as Socket & { destroySoon(): void };
  const destroySoon = target.destroySoon;
  target.destroySoon = function lingeringDestroySoon(this: Socket) {
    if (req.complete || socket.destroyed) {
      destroySoon.call(this);
      return;
    }
    let discarded = 0;
    const close = () => {
      clearTimeout(timer);
      req.off('data', count);
      if (!socket.destroyed) socket.destroy();
    };
    const count = (chunk: Buffer) => {
      discarded += chunk.length;
      // Past the cap, stop reading and let TCP hold the client back until the
      // time runs out: by then it has read the answer.
      if (discarded > LINGER_MAX_BYTES) {
        req.off('data', count);
        req.pause();
        socket.pause();
      }
    };
    const timer = setTimeout(close, LINGER_MAX_MS);
    timer.unref();
    socket.once('close', close);
    req.once('end', close);
    req.on('data', count);
    req.resume();
    socket.end();
  };
}
