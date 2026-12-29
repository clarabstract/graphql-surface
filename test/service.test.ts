// The surface with the real command runner and, behind it, the real token check.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FailureRecord } from 'graphql-command-runner';
import { callerOrRefusal, createTokenCheck } from 'jwt-tenant-auth';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { headersOf } from 'node-http-refusal';
import { answerGraphqlRefusal, createGraphqlSurface } from '../src/index.ts';
import { SERVICE_NAME, added, createRunner } from './fixtures/service.ts';
import { ask, exchange, request } from './support/client.ts';
import { TENANTS, errorBody } from './support/fakes.ts';
import { serve, type Host } from './support/server.ts';

const AUDIENCE = 'https://notes.test/';
const USER = '01jdq8m2k4t9v6x3c5b7n0p2r6';
const [HOME, WORK] = TENANTS as [string, string];
const MiB = 1024 * 1024;

describe('the service', () => {
  let issuer: LocalIssuer;
  let host: Host;
  let member: Record<string, string>;
  const failures: FailureRecord[] = [];
  const logger = { error: () => {}, warn: () => {} };

  const tokenFor = async (tenants: Record<string, string[]>, scopes = ['read', 'write', 'admin']) => ({
    authorization: `Bearer ${await issuer.issueToken({ audience: AUDIENCE, userId: USER, tenants, scopes: scopes.map((scope) => `${SERVICE_NAME}:${scope}`) })}`,
  });

  before(async () => {
    issuer = await startLocalIssuer({ mode: 'test' });
    const tokenCheck = createTokenCheck({ mode: 'test', audience: AUDIENCE, trustedIssuers: [issuer.trustedIssuer] });
    const surface = createGraphqlSurface({ runner: await createRunner(failures) });
    host = await serve(async (req, res) => {
      const decision = await callerOrRefusal(() => tokenCheck.authenticate(headersOf(req)), logger);
      return decision.ok ? surface.handle(req, res, decision) : answerGraphqlRefusal(req, res, decision);
    });
    member = await tokenFor({ [HOME]: ['MEMBER'] });
  });
  after(async () => {
    await host.close();
    await issuer.close();
  });

  const run = async (query: string, more: object = {}, headers = member) => {
    const { status, text } = await ask(host.port, { query, ...more }, headers);
    return [status, JSON.parse(text)];
  };

  it('runs any document for the caller the token names, introspection included', async () => {
    assert.deepEqual(await run('{ whoami { userId roles } }'), [200, { data: { whoami: { userId: USER, roles: ['MEMBER'] } } }]);
    assert.deepEqual(await run('query E($t: String!) { echo(text: $t) }', { variables: { t: 'é' }, operationName: 'E' }), [200, { data: { echo: 'é' } }]);
    assert.deepEqual(await run('{ __schema { queryType { name } } }'), [200, { data: { __schema: { queryType: { name: 'Query' } } } }]);
  });

  it("answers a declared error with a 200, in the payload's errors", async () => {
    const add = (body: string) => run('mutation ($body: String!) { addNote(body: $body) { errors { __typename } } }', { variables: { body } });
    assert.deepEqual(await add('taken'), [200, { data: { addNote: { errors: [{ __typename: 'BodyTaken' }] } } }]);
    assert.deepEqual(await add('new'), [200, { data: { addNote: { errors: [] } } }]);
    assert.deepEqual(added, ['new']);
  });

  it("answers what the runner refuses with its outcome's code", async () => {
    const outcome = async (query: string, more?: object, headers?: Record<string, string>) => {
      const [status, { errors }] = await run(query, more, headers);
      return [status, ...new Set(errors.map((error: { extensions: object }) => JSON.stringify(error.extensions)))];
    };
    const bad = [400, '{"code":"BAD_USER_INPUT"}'];
    for (const query of ['', '{', '{ nope }', '{ whoami { userId } echo(text: "x") }', 'query A { whoami { userId } } query B { whoami { userId } }', 'subscription { x }', '{'.repeat(MiB / 4)]) {
      assert.deepEqual(await outcome(query), bad, query.slice(0, 80));
    }
    assert.deepEqual(await outcome('{ whoami { userId } }', { operationName: 'Other' }), bad);
    assert.deepEqual(await outcome('{ adminReport }'), [403, '{"code":"FORBIDDEN"}']);
    assert.deepEqual(await outcome('mutation { addNote(body: "x") { id } }', {}, await tokenFor({ [HOME]: ['MEMBER'] }, ['read', 'admin'])), [403, '{"code":"FORBIDDEN"}']);
  });

  it('gives Unexpected error. alone when a handler throws', async () => {
    failures.length = 0;
    assert.deepEqual(await run('{ broken }'), [500, errorBody('Unexpected error.', 'INTERNAL_SERVER_ERROR')]);
    assert.equal(host.calls.at(-1)!.state, 'resolved');
    assert.equal(failures.length, 1, "the runner's to log");
  });

  it('answers a name or token of 1 MiB with little', async () => {
    const long = 'a'.repeat(MiB - 300);
    const documents: [string, object?][] = [
      [`{ ${long}: nope }`],
      [`{ ${long}: whoami { userId nope } }`],
      [`{ ${long}: broken }`],
      [`{ ${long} }`],
      [`query ($${long}: Nope) { whoami { userId } }`],
      [`query ($${long}: String!) { echo(text: $${long.slice(0, 0)}x) }`],
      [`{ whoami { userId } } ${long}`],
      [`{ whoami { userId } "${long}" }`],
      ['query ($t: Int!) { echo(text: $t) }', { variables: { t: long } }],
      ['{ whoami { userId } }', { operationName: long }],
      [`{ whoami { ${'nope '.repeat(3000)} } }`],
    ];
    for (const [query, more] of documents) {
      const { status, text } = await ask(host.port, { query, ...more }, member);
      const { errors, ...rest } = JSON.parse(text);
      assert.ok(status === 400 || status === 500, `${query.slice(0, 20)}: ${status}`);
      assert.ok(text.length < 8000, `${query.slice(0, 20)}: ${text.length} characters`);
      assert.deepEqual(rest, {});
      assert.ok(errors.length <= 10);
      for (const error of errors) assert.deepEqual(Object.keys(error).filter((name) => !['message', 'locations', 'extensions'].includes(name)), []);
    }
  });

  it('survives variables nested 100,000 deep', async () => {
    const depth = 100_000;
    const { status, text } = await ask(host.port, `{"query":"query ($t: String!) { echo(text: $t) }","variables":{"t":${'['.repeat(depth)}${']'.repeat(depth)}}}`, member);
    assert.ok(status === 400 || status === 500, `${status} ${text.slice(0, 200)}`);
    assert.equal(host.calls.at(-1)!.state, 'resolved');
    assert.equal((await run('{ whoami { userId } }'))[0], 200);
  });

  it('refuses a request with no token, and one that names no tenant of several, without listing them', async () => {
    const refused = async (headers: Record<string, string>) => {
      const { answers, closed } = await exchange(host.port, request({ query: '{ whoami { userId } }' }, headers));
      assert.deepEqual([answers.length, closed], [1, true]);
      const { status, text } = answers[0]!;
      for (const tenant of TENANTS) assert.ok(!text.includes(tenant));
      return [status, JSON.parse(text).errors[0].extensions.code];
    };
    const several = await tokenFor({ [HOME]: ['MEMBER'], [WORK]: ['ADMIN'] });
    assert.deepEqual(await refused({}), [401, 'UNAUTHENTICATED']);
    assert.deepEqual(await refused({ cookie: member.authorization! }), [401, 'UNAUTHENTICATED']);
    assert.deepEqual(await refused(several), [400, 'BAD_USER_INPUT']);
    assert.deepEqual(await run('{ whoami { roles } }', {}, { ...several, 'tenant-id': WORK }), [200, { data: { whoami: { roles: ['ADMIN'] } } }]);
  });
});
