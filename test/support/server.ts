// A host for the tests: it gives every request to `handle`, `checkContinue`
// ones too, and keeps what became of each call.
import http from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo, Socket } from 'node:net';
import type { NodeRequest, NodeResponse } from 'node-http-refusal';

export interface Call {
  readonly req: NodeRequest;
  state: 'pending' | 'resolved' | 'rejected';
  /** What it rejected with. */
  error?: unknown;
  /** The bytes of the request's body taken from Node, and how many had been when the answer began. Node itself drops what it still holds once a refusal is written. */
  taken: number;
  takenBeforeAnswer?: number;
}

export interface Host {
  readonly port: number;
  readonly calls: Call[];
  readonly connections: Socket[];
  close(): Promise<void>;
}

export async function serve(handle: (req: NodeRequest, res: NodeResponse) => Promise<void>, version: 1 | 2 = 1): Promise<Host> {
  const calls: Call[] = [];
  const connections: Socket[] = [];
  const sessions: http2.ServerHttp2Session[] = [];
  const route = (req: NodeRequest, res: NodeResponse) => {
    const call: Call = { req, state: 'pending', taken: 0 };
    calls.push(call);
    const emit = req.emit;
    req.emit = function (this: NodeRequest, event: string, ...args: unknown[]) {
      if (event === 'data') call.taken += (args[0] as Buffer).byteLength;
      return emit.call(this, event as never, ...(args as never[]));
    } as never;
    const writeHead = res.writeHead as (...args: unknown[]) => never;
    res.writeHead = function (this: NodeResponse, ...args: unknown[]) {
      call.takenBeforeAnswer ??= call.taken;
      return writeHead.apply(this, args);
    } as never;
    handle(req, res).then(
      () => (call.state = 'resolved'),
      (error: unknown) => Object.assign(call, { state: 'rejected', error }),
    );
  };
  const server = version === 1 ? http.createServer(route) : http2.createServer(route);
  server.on('checkContinue', route);
  server.on('connection', (socket: Socket) => connections.push(socket));
  server.on('session', (session: http2.ServerHttp2Session) => sessions.push(session));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    calls,
    connections,
    async close() {
      for (const session of sessions) session.destroy();
      for (const socket of connections) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** How long a test waits for what has to come. Only a failure takes this long, so a busy machine has time. */
export const PATIENCE_MS = 20_000;

/** Waits until `holds` gives true, or fails saying `what` didn't come. */
export async function until(holds: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + PATIENCE_MS;
  while (!holds()) {
    if (performance.now() > deadline) throw new Error(`waited in vain: ${what}`);
    await pause(5);
  }
}

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
