import { GraphQLError, NoSchemaIntrospectionCustomRule, parse, validate } from 'graphql';
import type { Plugin } from 'graphql-yoga';
import { usePersistedOperations } from '@graphql-yoga/plugin-persisted-operations';
import { outcomeCode } from 'graphql-command-runner';
import type { Runner } from './run-with-runner-plugin.ts';

/** The modes a service runs in. Only `development` runs documents that aren't registered. */
export type Mode = 'development' | 'test' | 'production';

/**
 * True only for exactly `'development'`. Anything else, `'test'` and
 * unknown values or none included, runs registered documents only, so a typo
 * or a missing setting fails closed.
 */
export function runsAnyDocument(mode: unknown): boolean {
  return mode === 'development';
}

const NOT_FOUND = { code: outcomeCode('notFound', 'graphql') };
const BAD_INPUT = { code: outcomeCode('badInput', 'graphql') };

/**
 * Checks every registered document once, up front, in every mode. The
 * runner's own rule (`runner.documentProblems`: it parses, is valid against
 * the schema, and holds exactly one operation) is used as it is. On top of
 * that a registered document must use no introspection (`__schema`,
 * `__type`), since production refuses introspection and a registered
 * document runs in production. Returns the problems, one line each, naming the
 * document.
 */
export function registeredDocumentProblems(runner: Pick<Runner, 'schema' | 'documentProblems'>, documents: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [id, text] of documents) {
    const name = `registered document ${JSON.stringify(id)}`;
    let found: unknown;
    try {
      found = runner.documentProblems(text);
    } catch (error) {
      found = [`the runner couldn't check it: ${error instanceof Error ? error.message : String(error)}`];
    }
    if (!Array.isArray(found)) found = ['the runner returned no list of problems for it'];
    if ((found as string[]).length) {
      for (const problem of found as string[]) problems.push(`${name}: ${problem}`);
      continue;
    }
    // The runner found it sound, so it parses; only introspection is left.
    for (const error of validate(runner.schema, parse(text), [NoSchemaIntrospectionCustomRule])) {
      problems.push(`${name}: ${error.message}`);
    }
  }
  return problems;
}

/**
 * Which documents run. A request names a registered document with
 * `extensions.persistedQuery` = `{ version: 1, sha256Hash: "<id>" }` (the
 * persisted-operations plugin's format; the ID is the registered key, whatever
 * its form). A request carrying both an ID and a `query` is refused in both
 * modes. Unless `anyDocument` (development), nothing else runs and
 * introspection is refused; in development a `query` runs too.
 */
export function useRegisteredDocuments(anyDocument: boolean, documents: ReadonlyMap<string, string>): Plugin[] {
  const production = !anyDocument;
  const refuseBoth: Plugin = {
    onParams({ params }) {
      if (params.query != null && params.extensions?.['persistedQuery'] != null) {
        throw new GraphQLError('Send either a registered document ID or a query, not both.', { extensions: BAD_INPUT });
      }
    },
  };
  const persisted = usePersistedOperations({
    allowArbitraryOperations: !production,
    // A Map, so no ID can reach an inherited property such as `constructor`.
    getPersistedOperation: (id: string) => documents.get(id) ?? null,
    customErrors: {
      notFound: { message: 'No registered document has that ID.', extensions: NOT_FOUND },
      keyNotFound: {
        message: production
          ? 'Name a registered document by its ID in extensions.persistedQuery.sha256Hash.'
          : 'Send a query, or a registered document ID in extensions.persistedQuery.sha256Hash.',
        extensions: BAD_INPUT,
      },
      persistedQueryOnly: { message: 'Only registered documents run here: send its ID, not the document.', extensions: BAD_INPUT },
    },
  }) as Plugin;
  const plugins: Plugin[] = [refuseBoth, persisted];
  if (production) {
    // Registered documents were already checked for introspection; this keeps
    // it refused even if a document ever reached validation another way.
    plugins.push({
      onValidate({ addValidationRule }) {
        addValidationRule(NoSchemaIntrospectionCustomRule);
      },
    });
  }
  return plugins;
}
