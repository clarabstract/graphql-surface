import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildSchema } from 'graphql';
import type { ExecuteRequest, ExecuteResult, GraphQLResponse } from 'graphql-command-runner';
import { createGraphqlSurface, GRAPHQL_PATH } from '../../src/index.ts';
import { SERVICE_NAME, createRunner } from '../fixtures/service.ts';
import { post, serveSurface, testAuthenticate, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const runner = await createRunner();
const { tokenCheck } = testAuthenticate(SERVICE_NAME);

describe('createGraphqlSurface', () => {
  it('returns the endpoint for the host’s router', () => {
    const surface = createGraphqlSurface({ runner, tokenCheck });
    assert.equal(surface.path, '/graphql');
    assert.equal(GRAPHQL_PATH, '/graphql');
    assert.equal(typeof surface.handle, 'function');
  });

  it('refuses options it cannot serve, naming every problem', () => {
    assert.throws(
      () => createGraphqlSurface({ runner: {} as never, tokenCheck: { authenticate: 'no' } as never, maxRequestBodySize: 0 }),
      (error: unknown) =>
        error instanceof TypeError &&
        /runner must be/.test(error.message) &&
        /tokenCheck must be/.test(error.message) &&
        /maxRequestBodySize/.test(error.message),
    );
    for (const maxRequestBodySize of [-1, 1.5, Number.NaN, Infinity]) {
      assert.throws(() => createGraphqlSurface({ runner, tokenCheck, maxRequestBodySize }), TypeError);
    }
    assert.throws(() => createGraphqlSurface({ runner, tokenCheck, registeredDocuments: [] as never }), /registeredDocuments must be an object/);
    assert.throws(() => createGraphqlSurface({ runner, tokenCheck, registeredDocuments: { a: 1 as never, '': '{ whoami { userId } }' } }), (e: unknown) =>
      e instanceof TypeError && /"a" is not text/.test(e.message) && /empty ID/.test(e.message),
    );
  });

  it('refuses a registered document that uses introspection, in either mode', () => {
    for (const mode of ['production', 'development'] as const) {
      for (const text of ['{ __schema { types { name } } }', '{ __type(name: "Query") { name } }']) {
        assert.throws(() => createGraphqlSurface({ runner, tokenCheck, mode, registeredDocuments: { intro: text } }), /registered document "intro".*introspection/s);
      }
    }
  });

  it('refuses a registered document that does not parse or is not valid against the schema', () => {
    assert.throws(() => createGraphqlSurface({ runner, tokenCheck, registeredDocuments: { broken: '{ whoami {' } }), /"broken": it doesn't parse/);
    assert.throws(() => createGraphqlSurface({ runner, tokenCheck, registeredDocuments: { wrong: '{ nope }' } }), /"wrong": Cannot query field "nope"/);
  });

  it('refuses to start on a registered document that runs more than one operation, in every mode, naming it', () => {
    const documents = {
      two: '{ whoami { userId } echo(text: "x") }',
      aliased: '{ a: whoami { userId } b: whoami { userId } }',
      throughFragment: '{ ...Q } fragment Q on Query { whoami { userId } echo(text: "x") }',
      spreadTwice: '{ ...F ...F } fragment F on Query { whoami { userId } }',
      mutations: 'mutation { one: addNote(body: "a") { id } two: addNote(body: "b") { id } }',
      operations: 'query A { whoami { userId } } query B { echo(text: "b") }',
    };
    for (const mode of [undefined, 'production', 'test', 'development']) {
      for (const [id, text] of Object.entries(documents)) {
        assert.throws(
          () => createGraphqlSurface({ runner, tokenCheck, mode, registeredDocuments: { fine: '{ whoami { userId } }', [id]: text } }),
          (e: unknown) => e instanceof TypeError && e.message.includes(JSON.stringify(id)) && /exactly one/.test(e.message) && !e.message.includes('"fine"'),
          `${mode} ${id}`,
        );
      }
    }
  });

  it('refuses to start on a registered document of more than 10,000 tokens, naming it', () => {
    const big = `{ whoami { ${'userId '.repeat(10_000)}} }`;
    assert.throws(
      () => createGraphqlSurface({ runner, tokenCheck, registeredDocuments: { fine: '{ whoami { userId } }', big } }),
      (e: unknown) => e instanceof TypeError && /registered document "big": it doesn't parse: .*10000 tokens/.test(e.message) && !e.message.includes('"fine"'),
    );
  });

  it('checks registered documents against the schema the runner serves, and refuses a runner without one', () => {
    // The served schema holds the framework's declarations, so a document may name them.
    assert.doesNotThrow(() => createGraphqlSurface({ runner, tokenCheck, registeredDocuments: { add: 'mutation { addNote(body: "x") { id errors { ... on Error { message } } } }' } }));
    assert.throws(() => createGraphqlSurface({ runner: { execute: runner.execute } as never, tokenCheck }), /runner must be a command runner/);
    assert.throws(() => createGraphqlSurface({ runner: { service: runner.service } as never, tokenCheck }), /runner must be a command runner/);
  });

  it('accepts __typename in a registered document', () => {
    assert.doesNotThrow(() => createGraphqlSurface({ runner, tokenCheck, registeredDocuments: { typed: '{ whoami { __typename userId } }' } }));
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
  let answer: ((request: ExecuteRequest) => GraphQLResponse) | undefined;
  const logger = memoryLogger();
  const standIn = {
    service: { schema },
    async execute(request: ExecuteRequest): Promise<ExecuteResult> {
      seen.push(request);
      if (answer) return { outcome: 'internal', message: 'x', response: answer(request) };
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
      return { outcome: 'ok', result: request.caller.tenantId, response: { data: { tenant: request.caller.tenantId } } };
    },
  };
  const auth = testAuthenticate(SERVICE_NAME);

  before(async () => {
    http_ = await serveSurface({ runner: standIn as never, tokenCheck: auth.tokenCheck, mode: 'development', logger });
  });
  after(async () => {
    await http_.close();
  });

  it('hands execute the document’s text, variables, operation name and the caller', async () => {
    const query = 'query T($x: String) {\n  tenant(x: $x) # as sent\n}';
    const { body } = await post(http_.url, 'member-4', { query, variables: { x: 'y' }, operationName: 'T' });
    assert.deepEqual(body, { data: { tenant: auth.callers.get('member-4')!.tenantId } });
    const request = seen.at(-1)!;
    assert.equal(request.document, query);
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
        { data: { tenant: null }, errors: [{ message: 'password authentication failed for user svc' }] },
        { errors: [{ message: 'password authentication failed for user svc', extensions: {} }] },
        { data: { tenant: null }, errors: [{ message: 'boom', extensions: { code: 'SOMETHING_ELSE' } }] },
      ] as GraphQLResponse[]) {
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

  it('answers 500, masked, and logs when execute rejects', async () => {
    try {
      answer = () => {
        throw new Error('runner exploded at /srv/app');
      };
      const logged = logger.entries.length;
      const { status, body } = await post(http_.url, 'member-1', { query: '{ tenant }' });
      assert.equal(status, 500);
      assert.deepEqual(body, { errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
      assert.equal(logger.entries.length, logged + 1);
    } finally {
      answer = undefined;
    }
  });

  it('sends no status, header or extension that execute put on its result', async () => {
    try {
      answer = () =>
        ({
          data: { tenant: null },
          errors: [{ message: 'Bad x.', extensions: { code: 'BAD_USER_INPUT', http: { status: 418, headers: { 'x-injected': '1' } }, detail: 'internal' } }],
          extensions: { http: { status: 503, headers: { 'x-injected-too': '1' } }, debug: { sql: 'select 1' } },
        }) as unknown as GraphQLResponse;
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
    http_ = await serveSurface({ runner: await createRunner(), tokenCheck: auth.tokenCheck, mode: 'development', logger: throwingLogger });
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
