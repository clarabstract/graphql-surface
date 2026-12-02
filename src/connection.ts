import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

// How a connection ends after a refusal, and which requests a connection
// takes. Plain Node http; nothing here knows GraphQL, so the host uses the
// same two functions for its own answers.

/** The most of what arrives after a refusal that is read (and thrown away) before the connection is dropped. */
export const DISCARD_MAX_BYTES = 1024 * 1024;
/** The longest a refused connection is kept open, from the refusal. */
export const DISCARD_MAX_MS = 1000;

/**
 * The most one read from a socket brings: Node reads into 64 KiB buffers.
 * The discard stops reading while a further read can't take it past
 * `DISCARD_MAX_BYTES`, so the bound holds exactly, not to within a read.
 */
const MAX_READ_BYTES = 64 * 1024;

interface Closing {
  /** `socket.bytesRead` when the refusal was made. */
  readonly baseline: number;
  readonly timer: NodeJS.Timeout;
  held: boolean;
}

const closing = new WeakMap<Socket, Closing>();

/** True once a refusal on this connection has been made: it takes no further request. */
export function connectionIsClosing(socket: Socket | null | undefined): boolean {
  return !!socket && closing.has(socket);
}

/**
 * Ends the connection a refused request came on, so that the refusal reaches
 * a client that is still sending, and nothing more is taken from it. Call it
 * when the answer is decided (the answer must carry `Connection: close`).
 *
 * From that moment the connection takes no further request, pipelined or
 * not ({@link takeRequestInTurn} drops them). Once the answer is written the
 * server sends its FIN, then reads and throws away what arrives (Node's
 * parser frames it, nothing parses it, nothing keeps it) until the client
 * closes its side, `DISCARD_MAX_BYTES` have been read, or `DISCARD_MAX_MS`
 * have passed since the refusal. Past the byte bound it stops reading and
 * waits out the second, so the client has time to read the answer before
 * the connection is dropped; at the second it drops it.
 *
 * Without this, Node closes the socket as soon as the answer is written,
 * and closing a socket with unread bytes resets the connection: a client
 * that sent its body at once often loses the answer.
 */
export function closeConnectionAfterAnswer(req: IncomingMessage): void {
  const socket = req.socket as Socket | null;
  if (!socket || socket.destroyed || closing.has(socket)) return;
  const drop = () => {
    if (!socket.destroyed) socket.destroy();
  };
  const state: Closing = { baseline: socket.bytesRead, timer: setTimeout(drop, DISCARD_MAX_MS), held: false };
  state.timer.unref();
  closing.set(socket, state);

  const count = () => {
    const read = socket.bytesRead - state.baseline;
    if (read > DISCARD_MAX_BYTES - MAX_READ_BYTES) {
      // Something resumed reading after the hold: drop rather than go over.
      drop();
    } else if (!state.held && read > DISCARD_MAX_BYTES - 3 * MAX_READ_BYTES) {
      // Stop reading while there is room for the read already under way
      // (one was seen landing after the pause) and one more. The request is
      // paused too, or reading it would resume the socket.
      state.held = true;
      req.pause();
      socket.pause();
    }
  };
  // A 'data' listener also takes the socket back from Node's HTTP parser,
  // which then gets every chunk through its own listener, so each read is
  // seen here.
  socket.on('data', count);
  socket.once('close', () => {
    clearTimeout(state.timer);
    socket.off('data', count);
  });

  // Node calls destroySoon when a `Connection: close` answer is written.
  // Send the FIN instead, and let the client's FIN, the bound or the timer
  // end the connection.
  (socket as Socket & { destroySoon(): void }).destroySoon = function sendFinAndDiscard(this: Socket) {
    if (!this.destroyed && this.writable) this.end();
  };
}

/**
 * Runs `handle` for a request only when it is this connection's turn, and
 * never on a connection that is closing.
 *
 * Node parses requests pipelined on one connection as they arrive and hands
 * each to the server at once, before the one ahead of it is answered. A
 * request behind a refusal would then run, and its answer be thrown away
 * when the connection closes. So a request whose answer is queued behind
 * another waits until Node gives it the connection (which Node never does
 * after an answer that closes it), and a request on a connection that has
 * refused one is dropped unanswered.
 */
export function takeRequestInTurn(req: IncomingMessage, res: ServerResponse, handle: () => void | Promise<void>): void | Promise<void> {
  const socket = req.socket as Socket | null;
  if (!socket || socket.destroyed || connectionIsClosing(socket)) return;
  if (res.socket) return handle();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      res.off('socket', onTurn);
      socket.off('close', onClose);
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    const onTurn = () => {
      cleanup();
      if (socket.destroyed || connectionIsClosing(socket)) {
        resolve();
        return;
      }
      try {
        resolve(handle());
      } catch (error) {
        reject(error);
      }
    };
    res.once('socket', onTurn);
    socket.once('close', onClose);
  });
}
