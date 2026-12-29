// A small service, run by the real command runner over a stand-in for
// postgres.js, so no database is needed.
import type { Sql } from 'postgres';
import { createCommandRunner, newId, type CommandRunner, type FailureRecord, type Handler } from 'graphql-command-runner';

export const SERVICE_NAME = 'notes';

const SCHEMA = `
schema { query: Query mutation: Mutation }

enum Role { MEMBER ADMIN }

type Whoami @spec(path: "value-types.whoami") {
  userId: ID!
  roles: [String!]!
}

type Query {
  """Who the runner was told is calling."""
  whoami: Whoami! @allow(roles: [MEMBER, ADMIN])
  """Echoes its text."""
  echo(text: String!): String! @allow(roles: [MEMBER, ADMIN])
  """Only admins may call it."""
  adminReport: String @allow(roles: [ADMIN])
  """Throws something internal."""
  broken: String @allow(roles: [MEMBER])
}

type Mutation {
  """Adds a note, refused when the body is taken."""
  addNote(body: String!): AddNotePayload! @effect(kind: WRITE, idempotent: true) @allow(roles: [MEMBER])
}

type AddNotePayload {
  id: ID
  errors: [AddNoteError!]!
}

union AddNoteError = BodyTaken

type BodyTaken implements Error {
  message: String!
}
`;

/** The body of every note added. */
export const added: string[] = [];

const handlers: Record<string, Handler> = {
  whoami: ({ caller }) => ({ userId: caller.userId, roles: caller.roles }),
  echo: ({ args }) => args.text,
  adminReport: () => 'all good',
  broken() {
    throw new Error('secret internal detail: /srv/app/handler.ts line 42');
  },
  addNote({ args }) {
    if (args.body === 'taken') return { id: null, errors: [{ __typename: 'BodyTaken', message: 'That body is taken.' }] };
    added.push(args.body);
    return { id: newId(), errors: [] };
  },
};

// What the runner's look at its own table of runs finds.
const RUN_TABLE = {
  oid: '1',
  home: 'public',
  ordinary: 'true',
  columns: 'id uuid true, operation text true, ran_at timestamp with time zone true, records jsonb true, roles text[] true, tenant_id uuid true, user_id uuid true',
  key: 'tenant_id, id',
  open: 'true',
  rights: 'INSERT',
};

/**
 * Answers the runner's and pg-tenant-guard's own queries as a clean
 * PostgreSQL 18 would, telling them apart by the names they hold: when those
 * packages reword a query, this has to follow. Handlers here run none.
 */
function fakeSql(): Sql {
  const pool = (strings: TemplateStringsArray, ...values: unknown[]) => Promise.resolve(!strings.join('').includes('with role as') && values.includes('operation_run') ? [RUN_TABLE] : []);
  return Object.assign(pool, {
    async begin(_mode: string, work: (tx: unknown) => Promise<unknown>) {
      const started = '1764633600.123456';
      let state: object | undefined;
      const tx = (strings: TemplateStringsArray) => Promise.resolve(Object.assign([], { count: strings[0]!.includes('insert into operation_run') ? 1 : 0 }));
      tx.unsafe = async (text: string, values: unknown[] = []): Promise<unknown[]> => {
        if (text.includes('check_name')) return [];
        if (text.includes('server_version_num')) return [{ num: 180000, version: '18.0', login: 'service_login' }];
        if (text.includes("set_config('app.tenant_id'")) {
          const [, tenantId, userId, roles] = values;
          state = { tenant_id: tenantId, user_id: userId, roles, xact_start: started, temp_tables: 0, held_cursors: 0 };
          return [{ xact_start: started }];
        }
        return state && text.includes('held_cursors') ? [state] : [];
      };
      return work(tx);
    },
  }) as unknown as Sql;
}

export function createRunner(failures: FailureRecord[] = []): Promise<CommandRunner> {
  return createCommandRunner({ name: SERVICE_NAME, schema: SCHEMA, entitySpecs: [], handlers, sql: fakeSql(), logFailure: (record) => void failures.push(record) });
}
