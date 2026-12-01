import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildSchema, type DocumentNode, type ExecutionResult } from 'graphql';
import type { ExecuteRequest } from 'graphql-command-runner';
import { createGraphqlSurface, DEFAULT_MAX_REQUEST_BODY_SIZE, GRAPHQL_PATH } from '../../src/index.ts';
import { SERVICE_NAME, createRunner } from '../fixtures/service.ts';
import { post, serveSurface, testAuthenticate, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const runner = await createRunner();
const { authenticate } = testAuthenticate(SERVICE_NAME);

describe('createGraphqlSurface', () => {
  it('returns the endpoint for the host’s router', () => {
    const surface = createGraphqlSurface({ runner, authenticate });
    assert.equal(surface.path, '/graphql');
    assert.equal(GRAPHQL_PATH, '/graphql');
    assert.equal(typeof surface.handle, 'function');
    assert.equal(DEFAULT_MAX_REQUEST_BODY_SIZE, 1024 * 1024);
  });

  it('refuses options it cannot serve, naming every problem', () => {
    assert.throws(
      () => createGraphqlSurface({ runner: {} as never, authenticate: 'no' as never, mode: 'staging' as never, maxRequestBodySize: 0 }),
      (error: unknown) =>
        error instanceof TypeError &&
        /runner must be/.test(error.message) &&
        /authenticate must be/.test(error.message) &&
        /mode must be/.test(error.message) &&
        /maxRequestBodySize/.test(error.message),
    );
    for (const maxRequestBodySize of [-1, 1.5, Number.NaN, Infinity]) {
      assert.throws(() => createGraphqlSurface({ runner, authenticate, maxRequestBodySize }), TypeError);
    }
    assert.throws(() => createGraphqlSurface({ runner, authenticate, registeredDocuments: [] as never }), /registeredDocuments must be an object/);
    assert.throws(() => createGraphqlSurface({ runner, authenticate, registeredDocuments: { a: 1 as never, '': '{ whoami { userId } }' } }), (e: unknown) =>
      e instanceof TypeError && /"a" is not text/.test(e.message) && /empty ID/.test(e.message),
    );
  });

  it('refuses a registered document that uses introspection, in either mode', () => {
    for (const mode of ['production', 'development'] as const) {
      for (const text of ['{ __schema { types { name } } }', '{ whoami { userId } __type(name: "Query") { name } }']) {
        assert.throws(() => createGraphqlSurface({ runner, authenticate, mode, registeredDocuments: { intro: text } }), /registered document "intro".*introspection/s);
      }
    }
  });

  it('refuses a registered document that does not parse or is not valid against the schema', () => {
    assert.throws(() => createGraphqlSurface({ runner, authenticate, registeredDocuments: { broken: '{ whoami {' } }), /"broken" doesn't parse/);
    assert.throws(() => createGraphqlSurface({ runner, authenticate, registeredDocuments: { wrong: '{ nope }' } }), /"wrong": Cannot query field "nope"/);
  });

  it('accepts __typename in a registered document', () => {
    assert.doesNotThrow(() => createGraphqlSurface({ runner, authenticate, registeredDocuments: { typed: '{ whoami { __typename userId } }' } }));
  });
});

describe('one execution path', () => {
  let http_: Listening;
  const seen: ExecuteRequest[] = [];
  // Resolvers that must never run: every document goes to execute, never to Yoga's own executor.
  const schema = buildSchema('type Query { tenant(x: String): String }');
  schema.getQueryType()!.getFields()['tenant']!.resolve = () => {
    throw new Error('Yoga ran the schema itself');
  };
  const standIn = {
    schema,
    async execute(request: ExecuteRequest): Promise<ExecutionResult> {
      seen.push(request);
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
      return { data: { tenant: request.caller.tenantId } };
    },
  };
  const auth = testAuthenticate(SERVICE_NAME);

  before(async () => {
    http_ = await serveSurface({ runner: standIn as never, authenticate: auth.authenticate, mode: 'development', logger: memoryLogger() });
  });
  after(async () => {
    await http_.close();
  });

  it('hands execute the parsed document, variables, operation name and the caller', async () => {
    const { body } = await post(http_.url, 'member-4', { query: 'query T($x: String) { tenant(x: $x) }', variables: { x: 'y' }, operationName: 'T' });
    assert.deepEqual(body, { data: { tenant: auth.callers.get('member-4')!.tenantId } });
    const request = seen.at(-1)!;
    assert.equal((request.document as DocumentNode).kind, 'Document');
    assert.deepEqual(request.variables, { x: 'y' });
    assert.equal(request.operationName, 'T');
    assert.deepEqual(request.caller, auth.callers.get('member-4'));
  });

  it('gives each of 100 concurrent requests its own caller', async () => {
    const tokens = [...auth.callers.keys()].filter((t) => t.startsWith('member-'));
    const results = await Promise.all(
      Array.from({ length: 100 }, async (_, i) => {
        const token = tokens[i % tokens.length]!;
        const { body } = await post(http_.url, token, { query: '{ tenant }' });
        return body.data?.tenant === auth.callers.get(token)!.tenantId;
      }),
    );
    assert.equal(results.filter(Boolean).length, 100);
  });

  it('validates against the schema before execute is called', async () => {
    const count = seen.length;
    const { status, body } = await post(http_.url, 'member-1', { query: '{ missing }' });
    assert.equal(status, 400);
    assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
    assert.equal(seen.length, count);
  });
});
