// Decisions of a host's token check, and a runner that gives what a test says.
import type { ExecuteRequest, ExecuteResult } from 'graphql-command-runner';
import type { Authenticated } from 'jwt-tenant-auth';
import type { GraphqlHostDecision } from '../../src/index.ts';

export const TENANTS = ['01jdq8m2k4t9v6x3c5b7n0p2r4', '01jdq8m2k4t9v6x3c5b7n0p2r5'];

export const callerDecision = (userId = '01jdq8m2k4t9v6x3c5b7n0p2r6'): Authenticated => ({
  ok: true,
  caller: { userId, tenantId: TENANTS[0]!, roles: ['MEMBER'], scopes: ['notes:read', 'notes:write', 'notes:admin'] },
  tenants: TENANTS,
});

type HostRefusal = Exclude<GraphqlHostDecision, { ok: true }>;

/** Each refusal, with its status and code. */
export const REFUSALS: readonly (readonly [HostRefusal, number, string])[] = [
  [{ ok: false, outcome: 'unauthenticated', message: 'No valid token.' }, 401, 'UNAUTHENTICATED'],
  [{ ok: false, outcome: 'notAllowed', message: 'Not that tenant.' }, 403, 'FORBIDDEN'],
  [{ ok: false, outcome: 'badInput', message: 'Tenant-Id is malformed.' }, 400, 'BAD_USER_INPUT'],
  [{ ok: false, outcome: 'tenantNotNamed', message: 'Name the tenant.', tenants: TENANTS, tenantNames: { [TENANTS[0]!]: 'Acme' } }, 400, 'BAD_USER_INPUT'],
  [{ ok: false, outcome: 'internal' }, 500, 'INTERNAL_SERVER_ERROR'],
];

export const errorBody = (message: string, code: string) => ({ errors: [{ message, extensions: { code } }] });

export const ok = (data: unknown = {}) => ({ outcome: 'ok', result: null, response: { data } });
/** A refusal as the runner words one. */
export const refused = (outcome: string, errors: unknown, more: object = { message: 'Refused.' }) => ({ outcome, ...more, response: { errors } });

export function fakeRunner(run: (request: ExecuteRequest) => unknown = () => ok()) {
  const requests: ExecuteRequest[] = [];
  const fake = {
    requests,
    run,
    runner: {
      async execute(request: ExecuteRequest) {
        requests.push(request);
        return (await fake.run(request)) as ExecuteResult;
      },
    },
  };
  return fake;
}
