import { GraphQLError } from 'graphql';
import type { Plugin } from 'graphql-yoga';
import { DOCUMENT_TOO_DEEP, MAX_DOCUMENT_TOKENS } from 'graphql-command-runner';

/**
 * Yoga parses and validates a document before the runner sees it, so the
 * runner's bounds are applied here too: a document of more than
 * `MAX_DOCUMENT_TOKENS` tokens stops being parsed, and one nested so deeply
 * that parsing or validating it runs out of stack (a RangeError) is refused
 * as the caller's doing. Both are code-less GraphQL errors before execution,
 * which the error-codes plugin answers as bad input.
 */
export function useBoundedDocuments(): Plugin {
  return {
    onParse({ parseFn, setParseFn }) {
      setParseFn((source, options) => {
        try {
          return parseFn(source, { ...options, maxTokens: MAX_DOCUMENT_TOKENS });
        } catch (error) {
          throw error instanceof RangeError ? new GraphQLError(DOCUMENT_TOO_DEEP) : error;
        }
      });
    },
    onValidate({ validateFn, setValidationFn }) {
      setValidationFn((...args) => {
        try {
          return validateFn(...args);
        } catch (error) {
          if (error instanceof RangeError) return [new GraphQLError(DOCUMENT_TOO_DEEP)];
          throw error;
        }
      });
    },
  };
}
