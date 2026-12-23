// A small service for the surface's tests, run by the real command runner
// over a stand-in for postgres.js, so no database is needed.
import type { Sql } from 'postgres';
import { createCommandRunner, newId, type CommandRunner, type FailureRecord, type Handler } from 'graphql-command-runner';

export { newWire } from '../support/ids.ts';

export const SERVICE_NAME = 'notes';

export const SCHEMA = `
schema { query: Query mutation: Mutation }

enum Role { MEMBER ADMIN }

type Whoami @spec(path: "value-types.whoami") {
  userId: ID!
  roles: [String!]!
}

type Shelf @spec(path: "entities.shelf") {
  id: ID!
  name: String!
}

type Book @spec(path: "entities.book") {
  id: ID!
  title: String!
  shelf: Shelf!
}

type Query {
  """A shelf, so that one result holds it in full, as its label needs."""
  shelf: Shelf! @allow(roles: [MEMBER])
  """A book. Its handler returns the link to its shelf as the whole shelf, or as the shelf's bare ID."""
  book(wholeShelf: Boolean!): Book! @allow(roles: [MEMBER])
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

export const ENTITY_SPECS = [
  'entity: shelf\ndescription: A shelf books stand on.\nlabel: "{properties.name}"\nproperties:\n  name:\n    type: short-text\n',
  'entity: book\ndescription: A book on a shelf.\nlabel: "{properties.title}"\nproperties:\n  title:\n    type: short-text\n  shelf:\n    type: short-text\n',
];

/** Every call a handler saw, in order, with the caller's user ID as the handler saw it (a UUID). */
export const calls: { operation: string; userId: string }[] = [];

export const BOOK_ID = newId();
export const SHELF_ID = newId();

export const handlers: Record<string, Handler> = {
  shelf() {
    return { id: SHELF_ID, name: 'Top shelf' };
  },
  book({ args }) {
    calls.push({ operation: 'book', userId: '' });
    return { id: BOOK_ID, title: 'Dune', shelf: args.wholeShelf ? { id: SHELF_ID, name: 'Top shelf' } : SHELF_ID };
  },
  async whoami({ caller }) {
    calls.push({ operation: 'whoami', userId: caller.userId });
    // Lets concurrent requests overlap inside the runner.
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 15));
    return { userId: caller.userId, roles: caller.roles };
  },
  echo({ args, caller }) {
    calls.push({ operation: 'echo', userId: caller.userId });
    return args.text;
  },
  adminReport() {
    return 'all good';
  },
  broken() {
    throw new Error('secret internal detail: /srv/app/handler.ts line 42');
  },
  addNote({ args, caller }) {
    calls.push({ operation: 'addNote', userId: caller.userId });
    if (args.body === 'taken') return { id: null, errors: [{ __typename: 'BodyTaken', message: 'That body is taken.' }] };
    return { id: newId(), errors: [] };
  },
};

/**
 * A postgres.js stand-in that answers pg-tenant-guard's own queries the way
 * Postgres would on a clean connection: the wall check finds no gaps, the
 * scope it sets reads back unchanged, one transaction throughout, nothing
 * left on the connection. It tells them apart by the names they hold, as the
 * runner's own stand-in does. Handlers' queries return no rows.
 */
function fakeSql(): Sql {
  let transactions = 0;
  const pool = () => Promise.resolve([]);
  const sql = Object.assign(pool, {
    async begin(_mode: string, fn: (tx: unknown) => Promise<unknown>) {
      let state: Record<string, unknown> | undefined;
      // The transaction's start time, which marks it as the same transaction.
      const started = `${1_700_000_000 + ++transactions}.000001`;
      const tx = () => Promise.resolve(Object.assign([], { count: 0 }));
      tx.unsafe = async (text: string, values: unknown[] = []): Promise<unknown[]> => {
        if (text.includes('check_name')) return [];
        if (text.includes('server_version_num')) return [{ num: 180000, version: '18.0', login: 'service_login' }];
        if (text.includes("set_config('app.tenant_id'")) {
          const [, tenantId, userId, roles] = values;
          state = { tenant_id: tenantId, user_id: userId, roles, xact_start: started, temp_tables: 0, held_cursors: 0 };
          return [{ xact_start: started }];
        }
        if (state && text.includes('held_cursors')) return [{ ...state }];
        return [];
      };
      return fn(tx);
    },
  });
  return sql as unknown as Sql;
}

/** What the runner logged for each internal outcome. */
export const failures: FailureRecord[] = [];

export async function createRunner(): Promise<CommandRunner> {
  return createCommandRunner({
    name: SERVICE_NAME,
    schema: SCHEMA,
    entitySpecs: ENTITY_SPECS,
    handlers,
    sql: fakeSql(),
    logFailure: (record) => void failures.push(record),
  });
}
