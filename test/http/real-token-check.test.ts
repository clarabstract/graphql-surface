// The surface with jwt-tenant-auth's real token check, against a local
// issuer, and the real command runner: the contract between the three.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTokenCheck } from 'jwt-tenant-auth';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { SERVICE_NAME, createRunner, newWire } from '../fixtures/service.ts';
import { post, rawRequest, requestHead, serveSurface, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const AUDIENCE = 'https://notes.test/';
const WHOAMI = '{ whoami { userId roles } }';
const registeredDocuments = { 'whoami-v1': WHOAMI };
const byId = { extensions: { persistedQuery: { version: 1, sha256Hash: 'whoami-v1' } } };

describe('the surface with the real token check', () => {
  let issuer: LocalIssuer;
  let http_: Listening;
  const userId = newWire();
  const home = newWire();
  const work = newWire();
  const scopes = [`${SERVICE_NAME}:read`, `${SERVICE_NAME}:write`];

  before(async () => {
    // One mode for both, as the host passes it: test mode lets the token
    // check list the local issuer, and the surface runs registered documents only.
    issuer = await startLocalIssuer({ mode: 'test' });
    const tokenCheck = createTokenCheck({ mode: 'test', audience: AUDIENCE, trustedIssuers: [issuer.trustedIssuer] });
    http_ = await serveSurface({ runner: await createRunner(), tokenCheck, mode: 'test', registeredDocuments, logger: memoryLogger() });
  });
  after(async () => {
    await http_.close();
    await issuer.close();
  });

  const token = (tenants: Record<string, string[]>, extra: { defaultTenant?: string; audience?: string; expiresIn?: number } = {}) =>
    issuer.issueToken({ audience: extra.audience ?? AUDIENCE, userId, tenants, scopes, ...(extra.defaultTenant ? { defaultTenant: extra.defaultTenant } : {}), ...(extra.expiresIn !== undefined ? { expiresIn: extra.expiresIn } : {}) });

  it('runs a registered document for the caller a valid token names', async () => {
    const { status, body } = await post(http_.url, await token({ [home]: ['MEMBER'] }), byId);
    assert.equal(status, 200);
    assert.deepEqual(body, { data: { whoami: { userId, roles: ['MEMBER'] } } });
  });

  it('refuses a token sent only as a cookie as unauthenticated', async () => {
    const valid = await token({ [home]: ['MEMBER'] });
    const { status, headers, body } = await post(http_.url, undefined, byId, { cookie: `token=${valid}; access_token=${valid}; authorization=Bearer ${valid}` });
    assert.equal(status, 401);
    assert.equal(headers.get('www-authenticate'), 'Bearer');
    assert.equal(body.errors[0].extensions.code, 'UNAUTHENTICATED');
  });

  it('refuses a token for another audience, and an expired one, as unauthenticated', async () => {
    for (const bad of [await token({ [home]: ['MEMBER'] }, { audience: 'https://other.test/' }), await token({ [home]: ['MEMBER'] }, { expiresIn: -60 })]) {
      const { status, body } = await post(http_.url, bad, byId);
      assert.equal(status, 401);
      assert.equal(body.errors[0].extensions.code, 'UNAUTHENTICATED');
      assert.doesNotMatch(JSON.stringify(body), /eyJ/, 'no token content in the answer');
    }
  });

  it('refuses a tenant the token does not list with 403 FORBIDDEN', async () => {
    const { status, headers, body } = await post(http_.url, await token({ [home]: ['MEMBER'] }), byId, { 'Tenant-Id': work });
    assert.equal(status, 403);
    assert.equal(headers.get('connection'), 'close');
    assert.equal(body.errors[0].extensions.code, 'FORBIDDEN');
  });

  it('refuses a token that lists no tenant as not allowed, and one with no user as unauthenticated', async () => {
    const noTenant = await post(http_.url, await token({}), byId);
    assert.equal(noTenant.status, 403);
    assert.equal(noTenant.body.errors[0].extensions.code, 'FORBIDDEN');
    const noUser = await issuer.issueToken({ audience: AUDIENCE, userId, tenants: { [home]: ['MEMBER'] }, scopes, claims: { [`${issuer.trustedIssuer.claims.namespace}user_id`]: undefined } });
    const refused = await post(http_.url, noUser, byId);
    assert.equal(refused.status, 401);
    assert.equal(refused.body.errors[0].extensions.code, 'UNAUTHENTICATED');
  });

  it('refuses a token with several tenants, no default and none named, with 400 BAD_USER_INPUT', async () => {
    const { status, headers, body } = await post(http_.url, await token({ [home]: ['MEMBER'], [work]: ['MEMBER'] }), byId);
    assert.equal(status, 400);
    assert.equal(headers.get('connection'), 'close');
    assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
    const named = await post(http_.url, await token({ [home]: ['MEMBER'], [work]: ['ADMIN'] }), byId, { 'Tenant-Id': work });
    assert.deepEqual(named.body.data.whoami.roles, ['ADMIN']);
  });

  it('never picks the one tenant left after a tenant listed twice in different case is dropped: 400 BAD_USER_INPUT', async () => {
    const twice = await token({ [home]: ['MEMBER'], [home.toUpperCase()]: ['ADMIN'], [work]: ['MEMBER'] });
    const { status, body } = await post(http_.url, twice, byId);
    assert.equal(status, 400);
    assert.deepEqual(Object.keys(body), ['errors']);
    assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
    assert.doesNotMatch(JSON.stringify(body), new RegExp(work), 'the answer lists no tenant');
    const named = await post(http_.url, twice, byId, { 'Tenant-Id': work });
    assert.equal(named.status, 200);
    assert.deepEqual(named.body.data.whoami.roles, ['MEMBER']);
  });

  it('runs in the default tenant when the token marks one and the request names none', async () => {
    const { status, body } = await post(http_.url, await token({ [home]: ['MEMBER'], [work]: ['ADMIN'] }, { defaultTenant: work }), byId);
    assert.equal(status, 200);
    assert.deepEqual(body.data.whoami.roles, ['ADMIN']);
  });

  it('ignores X-Tenant-Id: only Tenant-Id names the tenant', async () => {
    const both = await token({ [home]: ['MEMBER'], [work]: ['ADMIN'] });
    const ignored = await post(http_.url, both, byId, { 'X-Tenant-Id': work });
    assert.equal(ignored.status, 400);
    assert.equal(ignored.body.errors[0].extensions.code, 'BAD_USER_INPUT');
    const single = await post(http_.url, await token({ [home]: ['MEMBER'] }), byId, { 'X-Tenant-Id': work });
    assert.equal(single.status, 200, 'a header the token check never reads changes nothing');
  });

  it('refuses an invalid token before reading any of the body', async () => {
    const head = requestHead({ Authorization: 'Bearer not.a.token', 'Content-Length': '100000' });
    const before = http_.sockets.length;
    const result = await rawRequest(http_.port, head, { body: Buffer.alloc(100_000, 'a'), bodyDelayMs: 1500, waitMs: 3000 });
    assert.equal(result.status, 401);
    assert.ok(result.firstByteMs !== null && result.firstByteMs < 1000);
    assert.equal(http_.sockets[before]?.bytesRead, Buffer.byteLength(head));
  });
});
