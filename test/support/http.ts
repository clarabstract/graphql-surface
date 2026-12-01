import net from 'node:net';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AuthenticateResult, RequestHeaders } from 'jwt-tenant-auth';
import { createGraphqlSurface, type GraphqlSurfaceOptions } from '../../src/index.ts';
import { newWire } from '../fixtures/service.ts';

export interface Listening {
  port: number;
  url: string;
  sockets: net.Socket[];
  close(): Promise<void>;
}

export async function listen(server: http.Server): Promise<Listening> {
  const sockets: net.Socket[] = [];
  server.on('connection', (socket) => sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    sockets,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A Node server that sends every request to the surface, as the host's router would send /graphql. */
export async function serveSurface(options: GraphqlSurfaceOptions): Promise<Listening> {
  const surface = createGraphqlSurface(options);
  const server = http.createServer({ requestTimeout: 30_000 }, (req, res) => void surface.handle(req, res));
  return listen(server);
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
 * A stand-in for jwt-tenant-auth's `authenticate`: `member-<n>` tokens are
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
    if (token === 'two-tenants') return { ok: false, outcome: 'badInput', message: 'Name the tenant with X-Tenant-Id.' };
    if (token === 'other-tenant') return { ok: false, outcome: 'notAllowed', message: 'The token does not list that tenant.' };
    if (token === 'garbage-result') return { ok: 'yes' } as unknown as AuthenticateResult;
    const caller = token ? callers.get(token) : undefined;
    if (caller) return { ok: true, caller };
    return { ok: false, outcome: 'unauthenticated', message: 'A valid bearer token is required.' };
  };
  return { callers, authenticate, calls: () => calls, seen };
}
