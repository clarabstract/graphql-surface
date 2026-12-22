import net from 'node:net';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AuthenticateResult, RequestHeaders } from 'jwt-tenant-auth';
import { answerAndClose, requestPath } from 'node-http-refusal';
import { createGraphqlSurface, type GraphqlSurfaceOptions } from '../../src/index.ts';
import { newWire } from '../fixtures/service.ts';

export interface Connection {
  socket: net.Socket;
  openedAt: number;
  /** performance.now() when the server's side closed, if it has. */
  closedAt?: number;
  /** How many requests Node's parser framed on this connection and handed to the server. */
  requests: number;
}

export interface Listening {
  port: number;
  url: string;
  sockets: net.Socket[];
  /** Every connection the server accepted, with when it opened and closed. */
  connections: Connection[];
  close(): Promise<void>;
}

export async function listen(server: http.Server): Promise<Listening> {
  const sockets: net.Socket[] = [];
  const connections: Connection[] = [];
  const bySocket = new WeakMap<net.Socket, Connection>();
  server.on('connection', (socket) => {
    sockets.push(socket);
    const connection: Connection = { socket, openedAt: performance.now(), requests: 0 };
    connections.push(connection);
    bySocket.set(socket, connection);
    socket.once('close', () => (connection.closedAt = performance.now()));
  });
  const count = (req: http.IncomingMessage) => {
    const connection = bySocket.get(req.socket as net.Socket);
    if (connection) connection.requests++;
  };
  // Every request Node hands the server comes through one of these. (A
  // checkContinue listener of its own would stop Node answering 100 itself,
  // so only a server that already listens gets one.)
  server.prependListener('request', count);
  if (server.listenerCount('checkContinue') > 0) server.prependListener('checkContinue', count);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    sockets,
    connections,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * A Node server that sends /graphql to the surface, as the host's router does,
 * and answers anything else 404. Like the host, it listens for
 * `checkContinue`, so Node doesn't answer `100 Continue` by itself and the
 * surface decides.
 */
export async function serveSurface(options: GraphqlSurfaceOptions): Promise<Listening> {
  const surface = createGraphqlSurface(options);
  const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (requestPath(req.url) === surface.path) void surface.handle(req, res);
    else answerAndClose(req, res, 404);
  };
  const server = http.createServer({ requestTimeout: 30_000 }, handle);
  server.on('checkContinue', handle);
  return listen(server);
}

export interface Exchange {
  /** Everything the server sent, as latin1 text. */
  raw: string;
  /** The status line of each response, in order, interim ones included. */
  statuses: number[];
  /** Milliseconds from connecting until the server sent its FIN, or null. */
  endedMs: number | null;
  /** Milliseconds from connecting until the connection closed, or null if it was still open at the end. */
  closedMs: number | null;
  /** True if the connection was reset rather than closed. */
  reset: boolean;
}

/**
 * A raw client. By default it keeps its side open after the server's FIN
 * (`allowHalfOpen`), as a client still sending its body would; with
 * `halfOpen: false` it closes its side as soon as the server does, as most
 * clients do. Writes each part in turn (a number is a pause in milliseconds);
 * with `stream`, keeps writing `stream.chunk` every `stream.everyMs` until the
 * connection closes or `waitMs` passes. Resolves when the server closes the
 * connection or `waitMs` passes.
 */
export function exchange(
  port: number,
  parts: (string | Buffer | number)[],
  options: { waitMs?: number; halfOpen?: boolean; stream?: { chunk: Buffer; everyMs: number } } = {},
): Promise<Exchange> {
  const { waitMs = 3000, halfOpen = true, stream } = options;
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    const start = performance.now();
    let raw = '';
    let endedMs: number | null = null;
    let closedMs: number | null = null;
    let reset = false;
    let interval: NodeJS.Timeout | undefined;
    const finish = () => {
      clearTimeout(timer);
      clearInterval(interval);
      socket.destroy();
      const statuses = [...raw.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((m) => Number(m[1]));
      resolve({ raw, statuses, endedMs, closedMs, reset });
    };
    const timer = setTimeout(finish, waitMs);
    socket.on('data', (chunk) => (raw += chunk.toString('latin1')));
    socket.on('end', () => {
      endedMs ??= performance.now() - start;
      if (!halfOpen) socket.end();
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNRESET') reset = true;
    });
    socket.on('close', () => {
      closedMs = performance.now() - start;
      finish();
    });
    socket.on('connect', async () => {
      for (const part of parts) {
        if (socket.destroyed) return;
        if (typeof part === 'number') await new Promise((r) => setTimeout(r, part));
        else socket.write(part, () => {});
      }
      if (stream) {
        interval = setInterval(() => {
          if (socket.destroyed || !socket.writable) return clearInterval(interval);
          socket.write(stream.chunk, () => {});
        }, stream.everyMs);
      }
    });
  });
}

/** POSTs a JSON body to /graphql and returns the status, headers and parsed body. */
export async function post(
  url: string,
  token: string | undefined,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: any }> {
  const response = await fetch(`${url}/graphql`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/graphql-response+json, application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: response.status, headers: response.headers, body: parsed };
}

export interface RawResult {
  /** Milliseconds from sending the headers to the first response byte, or null if none came. */
  firstByteMs: number | null;
  /** Milliseconds from sending the headers until the server closed the connection, or null. */
  closedMs: number | null;
  status: number | null;
  head: string;
  text: string;
}

/**
 * Sends `head` (request line and headers) over a raw socket, then `body`
 * after `bodyDelayMs` if the connection is still open. Resolves when the
 * server closes the connection or `waitMs` passes.
 */
export function rawRequest(port: number, head: string, options: { body?: Buffer | string; bodyDelayMs?: number; waitMs?: number } = {}): Promise<RawResult> {
  const { body, bodyDelayMs = 0, waitMs = 3000 } = options;
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    const start = performance.now();
    let firstByteMs: number | null = null;
    let closedMs: number | null = null;
    let data = '';
    let timer: NodeJS.Timeout;
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      const [headPart = '', ...rest] = data.split('\r\n\r\n');
      const status = /^HTTP\/1\.1 (\d{3})/.exec(headPart)?.[1];
      resolve({ firstByteMs, closedMs, status: status ? Number(status) : null, head: headPart, text: rest.join('\r\n\r\n') });
    };
    socket.on('connect', () => {
      socket.write(head);
      if (body !== undefined) {
        setTimeout(() => {
          if (!socket.destroyed && closedMs === null) socket.write(body, () => {});
        }, bodyDelayMs);
      }
    });
    socket.on('data', (chunk) => {
      if (firstByteMs === null) firstByteMs = performance.now() - start;
      data += chunk.toString('latin1');
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      closedMs = performance.now() - start;
      finish();
    });
    socket.on('end', () => {
      if (closedMs === null) closedMs = performance.now() - start;
    });
    timer = setTimeout(finish, waitMs);
  });
}

/** Request line and headers for a request to /graphql (a POST unless the method is given). */
export function requestHead(headers: Record<string, string>, method = 'POST', target = '/graphql'): string {
  const lines = [`${method} ${target} HTTP/1.1`, 'Host: 127.0.0.1', 'Content-Type: application/json', 'Accept: application/json'];
  for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/** One chunk of a chunked body, plus the final empty chunk when `last`. */
export function chunk(payload: Buffer | string, last = true): Buffer {
  const bytes = Buffer.from(payload);
  return Buffer.concat([Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, Buffer.from(last ? '\r\n0\r\n\r\n' : '\r\n')]);
}

/**
 * A stand-in for jwt-tenant-auth's token check (`tokenCheck`, or its `authenticate` alone): `member-<n>` tokens are
 * callers, a few tokens give each refusal, `throws` is a fault of the token
 * check itself. Only the Authorization header is read.
 */
export function testAuthenticate(serviceName: string, members = 20) {
  const scopes = [`${serviceName}:read`, `${serviceName}:write`];
  const callers = new Map<string, { userId: string; tenantId: string; roles: string[]; scopes: string[] }>(
    Array.from({ length: members }, (_, i) => [`member-${i}`, { userId: newWire(), tenantId: newWire(), roles: ['MEMBER'], scopes }]),
  );
  callers.set('admin', { userId: newWire(), tenantId: newWire(), roles: ['ADMIN'], scopes });
  let calls = 0;
  const seen: RequestHeaders[] = [];
  const authenticate = async (headers: RequestHeaders): Promise<AuthenticateResult> => {
    calls++;
    seen.push(headers);
    const token = /^Bearer (\S+)$/.exec(headers.get('authorization') ?? '')?.[1];
    if (token === 'throws') throw new Error('issuer keys unavailable: https://issuer.example/jwks.json');
    if (token === 'keys-unavailable') {
      // Shaped like jwt-tenant-auth's IssuerKeysUnavailableError, which the surface tells by its name.
      const error = new Error('The key a token names is not among the keys fetched from https://issuer.example/jwks.json less than 30 s ago', { cause: new Error('no applicable key') });
      error.name = 'IssuerKeysUnavailableError';
      throw error;
    }
    if (token === 'two-tenants') {
      return { ok: false, outcome: 'tenantNotNamed', message: 'Name the tenant with Tenant-Id.', tenants: [newWire(), newWire()] };
    }
    if (token === 'one-left') return { ok: false, outcome: 'tenantNotNamed', message: 'Name the tenant with Tenant-Id.', tenants: [newWire()] };
    if (token === 'bad-tenant-header') return { ok: false, outcome: 'badInput', message: 'Tenant-Id does not hold a tenant ID.' };
    if (token === 'other-tenant') return { ok: false, outcome: 'notAllowed', message: 'The token does not list that tenant.' };
    if (token === 'long-message') return { ok: false, outcome: 'unauthenticated', message: `The token was refused: ${'x'.repeat(5000)}` };
    if (token === 'long-tenant-message') return { ok: false, outcome: 'tenantNotNamed', message: 'y'.repeat(5000), tenants: [newWire(), newWire()] };
    if (token === 'garbage-result') return { ok: 'yes' } as unknown as AuthenticateResult;
    const caller = token ? callers.get(token) : undefined;
    if (caller) return { ok: true, caller, tenants: [caller.tenantId] };
    return { ok: false, outcome: 'unauthenticated', message: 'A valid bearer token is required.' };
  };
  return { callers, authenticate, tokenCheck: { authenticate }, calls: () => calls, seen };
}
