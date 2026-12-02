import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net, { type Socket } from 'node:net';

// How a connection ends after a refusal, and which requests a connection
// takes. Plain Node http; nothing here knows GraphQL, so the host uses the
// same functions for its own answers.

/** The most of what arrives after a refusal that is read (and thrown away) before the connection is dropped. */
export const DISCARD_MAX_BYTES = 1024 * 1024;
/** The longest a refused connection is kept open, from the refusal. */
export const DISCARD_MAX_MS = 1000;
/**
 * The most requests that may wait on one connection behind a request not yet
 * answered. One more and the connection is dropped at once, unanswered.
 */
export const MAX_WAITING_REQUESTS = 8;

/**
 * The most one read from a socket brings: Node reads into 64 KiB buffers.
 * The discard stops reading while a further read can't take it past
 * `DISCARD_MAX_BYTES`, so the bound holds exactly, not to within a read.
 */
const MAX_READ_BYTES = 64 * 1024;

interface Closing {
  /** `socket.bytesRead` when the refusal was made. */
  readonly baseline: number;
  /** `performance.now()` from which the connection is dropped. */
  readonly deadline: number;
  readonly timer: NodeJS.Timeout;
  held: boolean;
}

interface Waiting {
  readonly res: ServerResponse;
  readonly onTurn: () => void;
  readonly resolve: () => void;
}

/** One per connection, made the first time a request or a refusal touches it. */
interface Connection {
  /** Requests whose answers are queued behind one not yet answered, oldest first; at most `MAX_WAITING_REQUESTS`. */
  readonly waiting: Waiting[];
  closing: Closing | null;
}

const connections = new WeakMap<Socket, Connection>();

function connectionOf(socket: Socket): Connection {
  const known = connections.get(socket);
  if (known) return known;
  const connection: Connection = { waiting: [], closing: null };
  connections.set(socket, connection);
  // The connection's one close listener: requests still waiting when it
  // closes never get their turn, and are let go here.
  socket.once('close', () => {
    if (connection.closing) clearTimeout(connection.closing.timer);
    for (const waiting of connection.waiting.splice(0)) {
      waiting.res.off('socket', waiting.onTurn);
      waiting.resolve();
    }
  });
  return connection;
}

/** True once a refusal on this connection has been made: it takes no further request. */
export function connectionIsClosing(socket: Socket | null | undefined): boolean {
  return !!socket && !!connections.get(socket)?.closing;
}

/**
 * Throws if this Node lacks what the connection handling relies on: the
 * socket's `destroySoon`, which Node calls once an answer that closes the
 * connection is written (and which the discard replaces), and the response's
 * `_sent100`, which says whether Node already sent `100 Continue`. Without
 * them the discard, or the rule that only a checked caller is told to go
 * on, would silently stop working. The surface and the host call it when
 * they are made.
 */
export function assertConnectionInternals(): void {
  const problems: string[] = [];
  if (typeof (net.Socket.prototype as { destroySoon?: unknown }).destroySoon !== 'function') {
    problems.push('net.Socket.prototype.destroySoon is not a function, so a refused connection could not be kept open for the discard');
  }
  const response = new http.ServerResponse(new http.IncomingMessage(new net.Socket()));
  if (typeof (response as { _sent100?: unknown })._sent100 !== 'boolean') {
    problems.push("http.ServerResponse has no boolean _sent100, so it can't be told whether Node already sent 100 Continue");
  }
  if (problems.length) {
    throw new Error(`This Node (${process.version}) lacks what the connection handling relies on:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  }
}

/**
 * Ends the connection a refused request came on, so that the refusal reaches
 * a client that is still sending, and nothing more is taken from it. Call it
 * when the answer is decided (the answer must carry `Connection: close`).
 *
 * From that moment the connection takes no further request, and Node's HTTP
 * parser is taken off the socket: what arrives is never parsed as HTTP, only
 * counted and thrown away as raw bytes, at a constant cost per socket read
 * however it is framed. (Requests the parser framed before this moment, from
 * the read under way included, are dropped unanswered by
 * {@link takeRequestInTurn}.) Once the answer is written the server sends
 * its FIN, and the discard goes on until the client closes its side,
 * `DISCARD_MAX_BYTES` have been read, or `DISCARD_MAX_MS` have passed since
 * the refusal. Past the byte bound it stops reading and waits out the
 * second, so the client has time to read the answer before the connection is
 * dropped; at the second it drops it.
 *
 * Without this, Node closes the socket as soon as the answer is written,
 * and closing a socket with unread bytes resets the connection: a client
 * that sent its body at once often loses the answer.
 */
export function closeConnectionAfterAnswer(req: IncomingMessage): void {
  const socket = req.socket as Socket | null;
  if (!socket || socket.destroyed) return;
  const connection = connectionOf(socket);
  if (connection.closing) return;
  const drop = () => {
    if (!socket.destroyed) socket.destroy();
  };
  const timer = setTimeout(drop, DISCARD_MAX_MS);
  timer.unref();
  const state: Closing = { baseline: socket.bytesRead, deadline: performance.now() + DISCARD_MAX_MS, timer, held: false };
  connection.closing = state;

  const discard = () => {
    const read = socket.bytesRead - state.baseline;
    // The deadline is checked on every read as well, so the second holds
    // even when the timer runs late.
    if (read > DISCARD_MAX_BYTES - MAX_READ_BYTES || performance.now() >= state.deadline) {
      // Past the bound, or something resumed reading after the hold.
      drop();
    } else if (!state.held && read > DISCARD_MAX_BYTES - 3 * MAX_READ_BYTES) {
      // Stop reading while there is room for the read already under way
      // and one more. The request is paused too, or Node's reading of it
      // would resume the socket.
      state.held = true;
      req.pause();
      socket.pause();
    }
  };

  // Take the socket from Node's HTTP parser. Once anything else listens for
  // 'data', Node stops feeding the parser from C++ and feeds it through its
  // own 'data' listener instead; with that listener removed, the parser sees
  // nothing more (Node does the same when it hands a socket to an upgrade).
  // Nothing else on a server's socket listens for 'data'.
  const parserFeeds = socket.listeners('data') as ((chunk: Buffer) => void)[];
  socket.on('data', discard);
  for (const feed of parserFeeds) socket.off('data', feed);
  // Node may have paused the socket while a body waited to be read.
  socket.resume();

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
 * refused one is dropped unanswered. At most `MAX_WAITING_REQUESTS` wait on
 * one connection: one more drops the connection at once, unanswered.
 */
export function takeRequestInTurn(req: IncomingMessage, res: ServerResponse, handle: () => void | Promise<void>): void | Promise<void> {
  const socket = req.socket as Socket | null;
  if (!socket || socket.destroyed) return;
  const connection = connectionOf(socket);
  if (connection.closing) return;
  if (res.socket) return handle();
  if (connection.waiting.length >= MAX_WAITING_REQUESTS) {
    socket.destroy();
    return;
  }
  return new Promise<void>((resolve, reject) => {
    const waiting: Waiting = {
      res,
      resolve: () => resolve(),
      onTurn: () => {
        const at = connection.waiting.indexOf(waiting);
        if (at !== -1) connection.waiting.splice(at, 1);
        if (socket.destroyed || connection.closing) {
          resolve();
          return;
        }
        try {
          resolve(handle());
        } catch (error) {
          reject(error);
        }
      },
    };
    res.once('socket', waiting.onTurn);
    connection.waiting.push(waiting);
  });
}
