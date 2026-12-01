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

export const handlers: Record<string, Handler> = {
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

const SETTING_COLUMNS: Record<string, string> = { 'app.tenant_id': 'tenant_id', 'app.user_id': 'user_id', 'app.roles': 'roles' };

/**
 * A postgres.js stand-in: the startup wall check finds nothing, and a
 * transaction runs its callback. pg-tenant-guard's `set_config` query and its
 * closing state check are answered with the settings it set, as Postgres would.
 */
function fakeSql(): Sql {
  const sql = {
    async unsafe() {
      return [];
    },
    async begin(_mode: string, fn: (tx: unknown) => Promise<unknown>) {
      const state: Record<string, unknown> = { tenant_id: null, user_id: null, roles: null, temp_relations: 0 };
      const tx = (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (strings.join('').includes('set_config')) {
          for (let i = 0; i + 1 < values.length; i += 2) {
            const column = SETTING_COLUMNS[String(values[i])];
            if (column) state[column] = values[i + 1];
          }
          return Promise.resolve([{ ...state }]);
        }
        return Promise.resolve(Object.assign([], { count: 0 }));
      };
      // The closing state check reads the settings back; anything else (the startup wall check) finds nothing.
      tx.unsafe = async (text: string) => (text.includes('temp_relations') ? [{ ...state }] : []);
      return fn(tx);
    },
  };
  return sql as unknown as Sql;
}

export async function createRunner(): Promise<CommandRunner> {
  return createCommandRunner({ typeDefs, handlers, sql: fakeSql(), serviceName: SERVICE_NAME, logger: memoryLogger() });
}

export const newWire = () => encodeId(newId())!;
