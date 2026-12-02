import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { SERVICE_NAME, calls, createRunner } from '../fixtures/service.ts';
import { post, serveSurface, testAuthenticate, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';
import type { GraphqlSurfaceOptions } from '../../src/index.ts';

const WHOAMI = '{ whoami { userId roles __typename } }';
const ADD_NOTE = 'mutation AddNote($body: String!) { addNote(body: $body) { id errors { __typename ... on BodyTaken { message } } } }';
const TWO_OPERATIONS = 'query Me { whoami { userId } } query Echo($text: String!) { echo(text: $text) }';

const registeredDocuments = { 'whoami-v1': WHOAMI, 'add-note-v1': ADD_NOTE, 'two-v1': TWO_OPERATIONS, broken: '{ broken }' };
const byId = (id: string, rest: Record<string, unknown> = {}) => ({ extensions: { persistedQuery: { version: 1, sha256Hash: id } }, ...rest });

// Only exactly 'development' runs any document: every other mode, a typo
// or none at all runs registered documents only.
for (const [label, mode] of [
  ['production mode', 'production'],
  ['the default mode (none given)', undefined],
  ['test mode', 'test'],
  ['an unknown mode', 'staging'],
  ['a mode in another case', 'Development'],
] as const) {
  describe(`${label} over HTTP`, () => {
    let http_: Listening;
    const auth = testAuthenticate(SERVICE_NAME);

    before(async () => {
      const options: GraphqlSurfaceOptions = { runner: await createRunner(), authenticate: auth.authenticate, registeredDocuments, logger: memoryLogger() };
      if (mode) options.mode = mode;
      http_ = await serveSurface(options);
    });
    after(async () => {
      await http_.close();
    });

    it('runs a registered document named by its ID, for the caller', async () => {
      const { status, body } = await post(http_.url, 'member-2', byId('whoami-v1'));
      assert.equal(status, 200);
      assert.deepEqual(body, { data: { whoami: { userId: auth.callers.get('member-2')!.userId, roles: ['MEMBER'], __typename: 'Whoami' } } });
    });

    it('passes variables and the operation name to a registered document', async () => {
      const added = await post(http_.url, 'member-1', byId('add-note-v1', { variables: { body: 'taken' } }));
      assert.deepEqual(added.body.data.addNote.errors, [{ __typename: 'BodyTaken', message: 'That body is taken.' }]);
      const echoed = await post(http_.url, 'member-1', byId('two-v1', { operationName: 'Echo', variables: { text: 'hi' } }));
      assert.deepEqual(echoed.body, { data: { echo: 'hi' } });
    });

    it('refuses a document that is sent rather than named, and runs nothing', async () => {
      const before = calls.length;
      const { status, body } = await post(http_.url, 'member-1', { query: WHOAMI });
      assert.equal(status, 400);
      assert.deepEqual(body, { errors: [{ message: 'Only registered documents run here: send its ID, not the document.', extensions: { code: 'BAD_USER_INPUT' } }] });
      assert.equal(calls.length, before);
    });

    it('refuses introspection, sent as a document', async () => {
      for (const query of ['{ __schema { types { name } } }', '{ __type(name: "Query") { name } }']) {
        const { status, body } = await post(http_.url, 'member-1', { query });
        assert.equal(status, 400);
        assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
        assert.equal(body.data, undefined);
      }
    });

    it('refuses a request carrying both an ID and a document, even the registered one', async () => {
      for (const query of [WHOAMI, '{ adminReport }']) {
        const { status, body } = await post(http_.url, 'member-1', byId('whoami-v1', { query }));
        assert.equal(status, 400);
        assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
        assert.equal(body.data, undefined);
      }
    });

    it('answers an unknown ID with 404 and NOT_FOUND, inherited property names included', async () => {
      for (const id of ['nope', 'constructor', '__proto__', 'toString', 'hasOwnProperty', '']) {
        const { status, body } = await post(http_.url, 'member-1', byId(id));
        assert.equal(status, 404, id);
        assert.deepEqual(body, { errors: [{ message: 'No registered document has that ID.', extensions: { code: 'NOT_FOUND' } }] }, id);
      }
    });

    it('refuses a request that names no document, or names one in another form', async () => {
      for (const request of [
        {},
        { extensions: { persistedQuery: { version: 2, sha256Hash: 'whoami-v1' } } },
        { extensions: { persistedQuery: { version: 1, sha256Hash: 42 } } },
        { extensions: { persistedQuery: { version: 1, id: 'whoami-v1' } } },
        { documentId: 'whoami-v1' },
        { id: 'whoami-v1' },
      ]) {
        const { status, body } = await post(http_.url, 'member-1', request);
        assert.equal(status, 400, JSON.stringify(request));
        assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT', JSON.stringify(request));
      }
    });

    it('still checks the token first: no token, no registered document', async () => {
      const { status, headers } = await post(http_.url, undefined, byId('whoami-v1'));
      assert.equal(status, 401);
      assert.equal(headers.get('www-authenticate'), 'Bearer');
    });

    it('still masks what a handler throws', async () => {
      const { status, body } = await post(http_.url, 'member-1', byId('broken'));
      assert.equal(status, 200);
      assert.deepEqual(body.errors.map((e: any) => [e.message, e.extensions]), [['Unexpected error.', { code: 'INTERNAL_SERVER_ERROR' }]]);
      assert.doesNotMatch(JSON.stringify(body), /secret|srv|stack/);
    });
  });
}

describe('development mode with registered documents', () => {
  let http_: Listening;
  const auth = testAuthenticate(SERVICE_NAME);
  before(async () => {
    http_ = await serveSurface({ runner: await createRunner(), authenticate: auth.authenticate, mode: 'development', registeredDocuments, logger: memoryLogger() });
  });
  after(async () => {
    await http_.close();
  });

  it('runs a registered ID and a sent document alike', async () => {
    assert.equal((await post(http_.url, 'member-1', byId('whoami-v1'))).body.data.whoami.userId, auth.callers.get('member-1')!.userId);
    assert.equal((await post(http_.url, 'member-1', { query: WHOAMI })).body.data.whoami.userId, auth.callers.get('member-1')!.userId);
  });

  it('still refuses an ID together with a document, and answers an unknown ID with NOT_FOUND', async () => {
    assert.equal((await post(http_.url, 'member-1', byId('whoami-v1', { query: '{ adminReport }' }))).status, 400);
    assert.equal((await post(http_.url, 'member-1', byId('nope'))).body.errors[0].extensions.code, 'NOT_FOUND');
  });
});
