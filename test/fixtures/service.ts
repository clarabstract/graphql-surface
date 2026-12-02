// A small service for the surface's tests, run by the real command runner
// over a stand-in for postgres.js, so no database is needed.
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Sql } from 'postgres';
import { createCommandRunner, declaredError, encodeId, newId, type CommandRunner, type Handler } from 'graphql-command-runner';
import { memoryLogger } from '../support/memory-logger.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

export const SERVICE_NAME = 'notes';

export const SCHEMA = `
schema { query: Query mutation: Mutation }

enum Role { MEMBER ADMIN }

type Whoami {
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
  addNote(body: String!): AddNotePayload! @effect(kind: WRITE) @allow(roles: [MEMBER])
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

export const typeDefs = [readFileSync(path.join(here, 'framework.graphql'), 'utf8'), SCHEMA];

/** Every call a handler saw, in order. */
export const calls: { operation: string; userId: string }[] = [];

export const BOOK_ID = newId();
export const SHELF_ID = newId();

export const handlers: Record<string, Handler> = {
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
    if (args.body === 'taken') return { id: null, errors: [declaredError('BodyTaken', { message: 'That body is taken.' })] };
    return { id: newId() };
  },
};

/**
 * A postgres.js stand-in: the startup wall check finds nothing, the key table
 * check finds the table, and a
 * transaction runs its callback. pg-tenant-guard's opening query (it sets the
 * tenant, user and roles, given as parameters) and its closing state check are
 * answered as Postgres would answer them on a clean connection: the settings
 * it set, one transaction start time, no temporary tables and no held cursors.
 */
function fakeSql(): Sql {
  let transactions = 0;
  // A query on the pool itself is the runner's startup check of its idempotency key table: there is one.
  const pool = () => Promise.resolve([{ ready: true }]);
  const sql = Object.assign(pool, {
    async unsafe() {
      return [];
    },
    async begin(_mode: string, fn: (tx: unknown) => Promise<unknown>) {
      const state: Record<string, unknown> = {
        tenant_id: null,
        user_id: null,
        roles: null,
        // The transaction's start time, which marks it as the same transaction.
        xact_start: `${1_700_000_000 + ++transactions}.000001`,
        temp_tables: 0,
        held_cursors: 0,
      };
      // The wall check first asks for the server's version (it needs 15 or later): this is 18.
      const tx = (strings?: TemplateStringsArray) =>
        Promise.resolve(Object.assign(strings?.join('').includes('server_version_num') ? [{ num: 180000, version: '18.0' }] : [], { count: 0 }));
      tx.unsafe = async (text: string, params: unknown[] = []) => {
        if (text.includes('set_config')) {
          [, state.tenant_id, , state.user_id, , state.roles] = params;
          return [{ xact_start: state.xact_start }];
        }
        // The closing state check; anything else (the startup wall check) finds nothing.
        if (text.includes("current_setting('app.tenant_id', true) as tenant_id")) return [{ ...state }];
        return [];
      };
      return fn(tx);
    },
  });
  return sql as unknown as Sql;
}

export async function createRunner(): Promise<CommandRunner> {
  return createCommandRunner({ typeDefs, handlers, sql: fakeSql(), serviceName: SERVICE_NAME, logger: memoryLogger() });
}

export const newWire = () => encodeId(newId())!;
