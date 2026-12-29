import type { CheckFailed, Refused, TenantNotNamed } from 'jwt-tenant-auth';
import type { NodeRequest, NodeResponse } from 'node-http-refusal';
import { admit } from './admission.ts';
import { refusalAnswer } from './answers.ts';
import { readDecision } from './host-decision.ts';

/**
 * Answers a request that the host's token check gave no caller for,
 * in GraphQL's form. It needs no service set up, so the host uses it
 * at the GraphQL path while GraphQL is off too, and nobody can tell
 * from a refusal whether it is on:
 *
 * | Refusal | Status | Code |
 * | --- | --- | --- |
 * | `unauthenticated` | 401 | `UNAUTHENTICATED` |
 * | `notAllowed` | 403 | `FORBIDDEN` |
 * | `badInput`, `tenantNotNamed` | 400 | `BAD_USER_INPUT` |
 * | `internal` | 500 | `INTERNAL_SERVER_ERROR` |
 *
 * The 401 has `WWW-Authenticate: Bearer` and no other answer has a
 * challenge. The body has the form `GraphqlSurface` gives, with the
 * refusal's message, or `Unexpected error.` for the 500. It is at
 * most 1 KiB: a message that would make it longer is replaced by
 * `A valid bearer token is required.` for the 401, and by `The
 * request was refused.` for the others. No answer lists the tenants
 * or says how many there are.
 *
 * The answer depends on the kind of refusal and its message, and on
 * nothing of the request but whether it is a HEAD, which gets no
 * body. So it is the same whatever the method, `Accept` or
 * `Content-Type`. None of the request's own body is read and no
 * `100 Continue` is sent. Afterwards the connection closes on
 * HTTP/1.1, and the stream ends on HTTP/2. It is safe to call
 * concurrently, and resolves once the request is dealt with. A
 * request behind another waits its turn as with
 * `GraphqlSurface.handle`, its promise included.
 *
 * @throws {TypeError} (by rejecting, with nothing answered) `refusal`
 *   isn't a refusal as `GraphqlSurface` tells one.
 *
 * @spec(partly: "framework-runtime:requirements.graphql.any-document-with-a-token")
 * Checking the token, and using this wherever the host's rules say
 * GraphQL's form applies, are the host's.
 * @spec(partly: "framework-runtime:requirements.errors.codes-per-surface")
 * The table of codes is the runner's.
 */
export async function answerGraphqlRefusal(
  req: NodeRequest,
  res: NodeResponse,
  refusal: Refused | TenantNotNamed | CheckFailed,
): Promise<void> {
  const decision = readDecision(refusal);
  if (!decision || !('refusal' in decision)) throw new TypeError("The refusal isn't one that the host's token check gives.");
  const answer = refusalAnswer(decision.refusal);
  await admit(req, res, { body: 'none', check: () => answer });
}
