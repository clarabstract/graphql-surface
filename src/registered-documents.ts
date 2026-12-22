import {
  GraphQLError,
  Kind,
  NoSchemaIntrospectionCustomRule,
  parse,
  specifiedRules,
  validate,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionNode,
} from 'graphql';
import type { Plugin } from 'graphql-yoga';
import { usePersistedOperations } from '@graphql-yoga/plugin-persisted-operations';
import { DOCUMENT_LIMITS } from 'graphql-command-runner';
import { DOCUMENT_TOO_DEEP } from './bounded-documents-plugin.ts';
import { graphqlCode } from './logging.ts';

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

const BAD_INPUT = { code: graphqlCode('badInput') };

/**
 * The fields a selection set selects at its own level, as written: every
 * spread of a fragment counts again, as the runner counts them. `inside`
 * holds the fragments being expanded, which only guards against a cycle
 * (validation has already refused one).
 */
function rootFieldCount(selections: readonly SelectionNode[], fragments: ReadonlyMap<string, FragmentDefinitionNode>, inside = new Set<string>()): number {
  let count = 0;
  for (const selection of selections) {
    if (selection.kind === Kind.FIELD) count++;
    else if (selection.kind === Kind.INLINE_FRAGMENT) count += rootFieldCount(selection.selectionSet.selections, fragments, inside);
    else if (!inside.has(selection.name.value)) {
      const fragment = fragments.get(selection.name.value);
      if (!fragment) continue;
      inside.add(selection.name.value);
      count += rootFieldCount(fragment.selectionSet.selections, fragments, inside);
      inside.delete(selection.name.value);
    }
  }
  return count;
}

/**
 * Checks every registered document once, up front, in every mode: it parses
 * within the runner's token limit, is valid against the schema the runner
 * serves, holds exactly one operation selecting exactly one root field, and
 * uses no introspection (`__schema`, `__type`), since production refuses
 * introspection and a registered document runs in production. Returns the
 * problems, one line each, naming the document.
 *
 * The runner's other rules (such as reading past a link, or one field under
 * two response keys) are checked when it runs the document, and up front by
 * `createCommandRunner` for the documents the service registers with it
 * (`ServiceDefinition.documents`): give it the same ones.
 */
export function registeredDocumentProblems(schema: GraphQLSchema, documents: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [id, text] of documents) {
    const name = `registered document ${JSON.stringify(id)}`;
    let document: DocumentNode;
    try {
      document = parse(text, { maxTokens: DOCUMENT_LIMITS.maxTokens });
    } catch (error) {
      problems.push(`${name}: it doesn't parse: ${error instanceof RangeError ? DOCUMENT_TOO_DEEP : error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    let errors: readonly GraphQLError[];
    try {
      errors = validate(schema, document, [...specifiedRules, NoSchemaIntrospectionCustomRule]);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      errors = [new GraphQLError(DOCUMENT_TOO_DEEP)];
    }
    if (errors.length) {
      for (const error of errors) problems.push(`${name}: ${error.message}`);
      continue;
    }
    const operations = document.definitions.filter((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION);
    if (operations.length !== 1) {
      problems.push(`${name}: it holds ${operations.length} operations, and a document holds exactly one`);
      continue;
    }
    const fragments = new Map(
      document.definitions.filter((d): d is FragmentDefinitionNode => d.kind === Kind.FRAGMENT_DEFINITION).map((d) => [d.name.value, d]),
    );
    const roots = rootFieldCount(operations[0]!.selectionSet.selections, fragments);
    if (roots !== 1) problems.push(`${name}: it selects ${roots} root fields, and a document selects exactly one`);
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
      // No GraphQL code stands for a missing document: it is the request's fault.
      notFound: { message: 'No registered document has that ID.', extensions: BAD_INPUT },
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
