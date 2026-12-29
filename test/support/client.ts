// Clients that show exactly what the server sends, and when it closes.
import http2 from 'node:http2';
import net from 'node:net';
import { PATIENCE_MS } from './server.ts';

export interface Answer {
  readonly status: number;
  /** By lower-case name. */
  readonly headers: Record<string, string>;
  readonly text: string;
}

export interface Exchange {
  /** Everything the server sent. */
  readonly raw: string;
  /** Its whole answers, without any `100 Continue`. */
  readonly answers: Answer[];
  readonly continued: boolean;
  /** Whether the server closed the connection. */
  readonly closed: boolean;
}

type Headers = Record<string, string | string[] | undefined>;

/** A request's head. JSON by default; `undefined` leaves a header out. */
export function head(headers: Headers = {}, method = 'POST', target = '/graphql'): string {
  const lines = Object.entries({ host: 'localhost', 'content-type': 'application/json', ...headers }).flatMap(([name, value]) => (value === undefined ? [] : [value].flat().map((one) => `${name}: ${one}`)));
  return `${[`${method} ${target} HTTP/1.1`, ...lines].join('\r\n')}\r\n\r\n`;
}

/** A whole request. Anything but text and bytes is sent as JSON. */
export function request(body: unknown, headers: Headers = {}, method = 'POST', target = '/graphql'): string {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return head({ 'content-length': String(Buffer.byteLength(text)), ...headers }, method, target) + text;
}

/** A body in one chunk. */
export function chunked(body: Buffer | string, last = true): Buffer {
  const bytes = Buffer.from(body);
  return Buffer.concat([Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, Buffer.from(last ? '\r\n0\r\n\r\n' : '\r\n')]);
}

function parse(raw: Buffer, bodiless: boolean): { answers: Answer[]; continued: boolean } {
  const answers: Answer[] = [];
  let continued = false;
  let rest = raw;
  for (;;) {
    const end = rest.indexOf('\r\n\r\n');
    if (end === -1) return { answers, continued };
    const [first = '', ...lines] = rest.subarray(0, end).toString('latin1').split('\r\n');
    const status = Number(first.split(' ')[1]);
    rest = rest.subarray(end + 4);
    if (status === 100) {
      continued = true;
      continue;
    }
    const headers = Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]));
    const length = bodiless ? 0 : Number(headers['content-length'] ?? 0);
    if (rest.length < length) return { answers, continued };
    answers.push({ status, headers, text: rest.subarray(0, length).toString('utf8') });
    rest = rest.subarray(length);
  }
}

/**
 * Writes each part in turn over one connection (a number is a pause), until
 * the server closes it. The client leaves first only a moment after the server
 * has sent `count` answers, or `leaveWhen` holds.
 */
export async function exchange(port: number, parts: string | (string | Buffer | number)[], { count = Infinity, leaveWhen = () => false, bodiless = false }: { count?: number; leaveWhen?: () => boolean; bodiless?: boolean } = {}): Promise<Exchange> {
  const socket = net.connect(port, '127.0.0.1');
  const received: Buffer[] = [];
  let closed = false;
  // A reset is a close too.
  socket.on('error', () => {});
  socket.on('data', (data) => received.push(data));
  socket.on('close', () => (closed = true));
  await new Promise((resolve) => socket.once('connect', resolve));
  for (const part of [parts].flat()) {
    if (typeof part === 'number') await new Promise((resolve) => setTimeout(resolve, part));
    else if (!socket.destroyed) socket.write(part);
  }
  const read = () => parse(Buffer.concat(received), bodiless);
  const isDone = () => closed || read().answers.length >= count || leaveWhen();
  const deadline = performance.now() + PATIENCE_MS;
  while (!isDone() && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!closed) await new Promise((resolve) => setTimeout(resolve, 60));
  const result = { ...read(), raw: Buffer.concat(received).toString('utf8'), closed };
  socket.destroy();
  return result;
}

/** One request that keeps its connection, and its answer. */
export async function ask(port: number, body: unknown, headers: Headers = {}): Promise<Answer & { readonly closed: boolean }> {
  const { answers, closed, raw } = await exchange(port, request(body, headers), { count: 1 });
  if (answers.length !== 1) throw new Error(`${answers.length} answers: ${raw.slice(0, 500)}`);
  return { ...answers[0]!, closed };
}

export interface Http2Answer extends Answer {
  readonly continued: boolean;
  readonly resetCode: number;
}

/** One stream. Unless `end`, the request is left open. */
export function askHttp2(session: http2.ClientHttp2Session, body: string | Buffer, headers: http2.OutgoingHttpHeaders = {}, end = true): Promise<Http2Answer> {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ':method': 'POST', ':path': '/graphql', 'content-type': 'application/json', ...headers }, { endStream: false });
    let received: http2.IncomingHttpHeaders = {};
    let text = '';
    let continued = false;
    const timer = setTimeout(() => (reject(new Error('the stream stayed open')), stream.destroy()), PATIENCE_MS);
    stream.on('continue', () => (continued = true));
    stream.on('response', (response) => (received = response));
    stream.setEncoding('utf8').on('data', (data: string) => (text += data));
    stream.on('error', () => {});
    stream.on('close', () => {
      clearTimeout(timer);
      resolve({ status: Number(received[':status']), headers: received as Record<string, string>, text, continued, resetCode: stream.rstCode ?? -1 });
    });
    if (end) stream.end(body);
    else stream.write(body);
  });
}
