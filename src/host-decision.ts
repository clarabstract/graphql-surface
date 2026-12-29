// Tells apart what the host hands over. This decides who a document runs as,
// so nothing that only looks like a caller gets past it.
import type { Caller, CheckFailed, Refused, TenantNotNamed } from 'jwt-tenant-auth';

export type HostRefusal = Refused | TenantNotNamed | CheckFailed;

const WITH_MESSAGE: ReadonlySet<unknown> = new Set(['unauthenticated', 'notAllowed', 'badInput', 'tenantNotNamed'] satisfies HostRefusal['outcome'][]);

/** The caller or the refusal in what was given, or undefined when it is neither. Each part is read once, so what was checked is what is used. */
export function readDecision(given: unknown): { readonly caller: Caller } | { readonly refusal: HostRefusal } | undefined {
  let parts: Record<string, unknown>;
  try {
    const { ok, outcome, message, caller } = given as Record<string, unknown>;
    parts = { ok, outcome, message, caller };
  } catch {
    // Nothing was given, or reading it throws.
    return undefined;
  }
  const { ok, outcome, message, caller } = parts;
  if (ok === true) return outcome === undefined && typeof caller === 'object' && caller !== null ? { caller: caller as Caller } : undefined;
  if (ok !== false) return undefined;
  if (outcome === 'internal') return { refusal: { ok, outcome } };
  return WITH_MESSAGE.has(outcome) && typeof message === 'string' ? { refusal: { ok, outcome, message } as HostRefusal } : undefined;
}
