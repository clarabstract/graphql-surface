import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { SERVICE_NAME, calls, createRunner } from '../fixtures/service.ts';
import { serveSurface, testAuthenticate, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const WHOAMI = '{ whoami { userId } }';
const ADD_NOTE = 'mutation { addNote(body: "never") { id } }';
const registeredDocuments = { 'whoami-v1': WHOAMI, 'add-note-v1': ADD_NOTE };
const byId = (id: string) => JSON.stringify({ extensions: { persistedQuery: { version: 1, sha256Hash: id } } });

/** A request of any method, however odd, as a Node client sends it. */
function send(port: number, method: string, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', method, path: '/graphql', headers: body === undefined ? headers : { ...headers, 'content-length': String(Buffer.byteLength(body)) } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// What a surface can't take at all is bad input with the status that names
// the reason, whatever mode the service runs in.
for (const mode of ['production', 'development'] as const) {
  describe(`a request the GraphQL surface can't take at all, in ${mode} mode`, () => {
    let http_: Listening;
    const auth = testAuthenticate(SERVICE_NAME);
    const valid = { authorization: 'Bearer member-1' };

    before(async () => {
      http_ = await serveSurface({ runner: await createRunner(), authenticate: auth.authenticate, mode, registeredDocuments, logger: memoryLogger() });
    });
    after(async () => {
      await http_.close();
    });

    function assertBadInput(result: { status: number; text: string }, status: number, label: string) {
      assert.equal(result.status, status, label);
      if (result.text === '') return; // a HEAD answer has no body
      const body = JSON.parse(result.text);
      assert.equal(body.errors.length, 1, label);
      assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT', label);
      assert.deepEqual(Object.keys(body.errors[0].extensions), ['code'], label);
      assert.equal(body.data, undefined, label);
    }

    it('answers every method but POST with 405, even a GET naming a registered query, and runs nothing', async () => {
      const before = calls.length;
      const persisted = encodeURIComponent(JSON.stringify({ persistedQuery: { version: 1, sha256Hash: 'whoami-v1' } }));
      for (const path of [`/graphql?extensions=${persisted}`, `/graphql?query=${encodeURIComponent(WHOAMI)}`, `/graphql?query=${encodeURIComponent(ADD_NOTE)}`]) {
        const response = await fetch(`${http_.url}${path}`, { headers: valid });
        assertBadInput({ status: response.status, text: await response.text() }, 405, `GET ${path}`);
        assert.equal(response.headers.get('allow'), 'POST');
      }
      for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'PROPFIND']) {
        const result = await send(http_.port, method, { ...valid, 'content-type': 'application/json' }, method === 'HEAD' ? undefined : byId('add-note-v1'));
        assertBadInput(result, 405, method);
        assert.equal(result.headers['allow'], 'POST', method);
      }
      assert.equal(calls.length, before);
    });

    it('answers a POST whose body is not JSON in UTF-8 with 415, and runs nothing', async () => {
      const before = calls.length;
      for (const type of [
        'text/plain',
        'application/x-www-form-urlencoded',
        'application/graphql',
        'multipart/form-data; boundary=x',
        'application/jsonx',
        'text/json',
        'application/json, text/plain',
        'application/json; charset=iso-8859-1',
        'application/json; charset=utf-16',
      ]) {
        assertBadInput(await send(http_.port, 'POST', { ...valid, 'content-type': type }, byId('add-note-v1')), 415, type);
      }
      assertBadInput(await send(http_.port, 'POST', valid, byId('add-note-v1')), 415, 'no content type');
      assert.equal(calls.length, before);
    });

    it('answers a POST whose Accept excludes every answer form with 406, and runs nothing', async () => {
      const before = calls.length;
      for (const accept of [
        'text/html',
        'text/event-stream',
        'multipart/mixed',
        'application/xml',
        'text/*',
        'application/json;q=0',
        '*/*;q=0',
        'application/json;q=0, application/graphql-response+json;q=0.0',
      ]) {
        assertBadInput(await send(http_.port, 'POST', { ...valid, 'content-type': 'application/json', accept }, byId('add-note-v1')), 406, accept);
      }
      assert.equal(calls.length, before);
    });

    it('still answers when Accept names a form it can answer in, in that form', async () => {
      const json = 'application/json';
      const graphqlResponse = 'application/graphql-response+json';
      for (const [accept, answered] of [
        ['*/*', json],
        ['application/*', json],
        ['application/json', json],
        ['application/graphql-response+json', graphqlResponse],
        ['text/html, application/json;q=0.5', json],
        ['application/json;q=0.001', json],
        ['', json],
        ['application/json; charset=utf-8', json],
        // JSON ruled out, but a range still covers the other form.
        ['application/json;q=0, */*', graphqlResponse],
        ['application/json;q=0, application/*', graphqlResponse],
      ]) {
        const headers = { ...valid, 'content-type': 'application/json; charset=UTF-8', ...(accept ? { accept } : {}) };
        const result = await send(http_.port, 'POST', headers, byId('whoami-v1'));
        assert.equal(result.status, 200, accept);
        assert.equal(result.headers['content-type']?.split(';')[0], answered, accept);
      }
    });

    it('stays the plain 401 for all of them without a valid token', async () => {
      const before = calls.length;
      const cases: [string, Record<string, string>][] = [
        ['GET', {}],
        ['PUT', { 'content-type': 'application/json' }],
        ['DELETE', {}],
        ['POST', { 'content-type': 'text/plain' }],
        ['POST', { 'content-type': 'application/json', accept: 'text/html' }],
      ];
      for (const credentials of [{}, { authorization: 'Bearer nobody' }] as Record<string, string>[]) {
        for (const [method, extra] of cases) {
          const result = await send(http_.port, method, { ...credentials, ...extra }, method === 'POST' ? byId('add-note-v1') : undefined);
          assert.equal(result.status, 401, `${method} ${JSON.stringify(extra)}`);
          assert.equal(result.headers['www-authenticate'], 'Bearer');
          assert.equal(JSON.parse(result.text).errors[0].extensions.code, 'UNAUTHENTICATED');
        }
      }
      assert.equal(calls.length, before);
    });
  });
}
