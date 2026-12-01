import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { GraphQLError, buildSchema, type DocumentNode, type ExecutionResult } from 'graphql';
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
  // A test can make the next answers something the real runner never returns.
  let answer: ((request: ExecuteRequest) => ExecutionResult) | undefined;
  const logger = memoryLogger();
  const standIn = {
    schema,
    async execute(request: ExecuteRequest): Promise<ExecutionResult> {
      seen.push(request);
      if (answer) return answer(request);
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
      return { data: { tenant: request.caller.tenantId } };
    },
  };
  const auth = testAuthenticate(SERVICE_NAME);

  before(async () => {
    http_ = await serveSurface({ runner: standIn as never, authenticate: auth.authenticate, mode: 'development', logger });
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

  it('masks and logs a code-less error from execute, with or without data', async () => {
    try {
      for (const result of [
        { data: null, errors: [new GraphQLError('password authentication failed for user svc')] },
        { errors: [new GraphQLError('password authentication failed for user svc')] },
        { data: { tenant: null }, errors: [new GraphQLError('boom', { extensions: { code: 'SOMETHING_ELSE' } })] },
      ]) {
        answer = () => result;
        const logged = logger.entries.length;
        const { body } = await post(http_.url, 'member-1', { query: '{ tenant }' });
        assert.deepEqual(body.errors, [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }], JSON.stringify(result));
        assert.doesNotMatch(JSON.stringify(body), /password|boom/);
        assert.equal(logger.entries.length, logged + 1);
      }
    } finally {
      answer = undefined;
    }
  });

  it('sends no status, header or extension that execute put on its result', async () => {
    try {
      answer = () => ({
        data: { tenant: null },
        errors: [new GraphQLError('Bad x.', { extensions: { code: 'BAD_USER_INPUT', http: { status: 418, headers: { 'x-injected': '1' } }, detail: 'internal' } })],
        extensions: { http: { status: 503, headers: { 'x-injected-too': '1' } }, debug: { sql: 'select 1' } },
      });
      const { status, headers, body } = await post(http_.url, 'member-1', { query: '{ tenant }' });
      assert.equal(status, 200);
      assert.equal(headers.get('x-injected'), null);
      assert.equal(headers.get('x-injected-too'), null);
      assert.deepEqual(body, { data: { tenant: null }, errors: [{ message: 'Bad x.', extensions: { code: 'BAD_USER_INPUT' } }] });
    } finally {
      answer = undefined;
    }
  });
});

describe('a logger that throws', () => {
  let http_: Listening;
  const auth = testAuthenticate(SERVICE_NAME);
  const throwingLogger = {
    error() {
      throw new Error('log sink down at /var/log/app');
    },
    warn() {
      throw new Error('log sink down at /var/log/app');
    },
  };
  before(async () => {
    http_ = await serveSurface({ runner: await createRunner(), authenticate: auth.authenticate, mode: 'development', logger: throwingLogger });
  });
  after(async () => {
    await http_.close();
  });

  it('still answers in GraphQL form, masked, with nothing of the failure', async () => {
    for (const [token, query, status] of [
      ['throws', '{ whoami { userId } }', 500],
      ['garbage-result', '{ whoami { userId } }', 500],
      ['member-1', '{ broken }', 200],
    ] as const) {
      const response = await post(http_.url, token, { query });
      assert.equal(response.status, status, token);
      assert.equal(response.body.errors?.[0]?.extensions?.code, 'INTERNAL_SERVER_ERROR', token);
      assert.doesNotMatch(JSON.stringify(response.body), /log sink|var\/log|at /, token);
    }
  });
});
