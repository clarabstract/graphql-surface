import { GraphQLError } from 'graphql';
import type { Plugin } from 'graphql-yoga';
import { DOCUMENT_LIMITS } from 'graphql-command-runner';

export const DOCUMENT_TOO_DEEP = 'The document is nested too deeply.';

/**
 * Yoga parses and validates a document before the runner sees it, so the
 * runner's token bound is applied here too: a document of more than
 * `DOCUMENT_LIMITS.maxTokens` tokens stops being parsed. One nested so
 * deeply that parsing or validating it runs out of stack (a RangeError) is
 * refused as the caller's doing. Both are code-less GraphQL errors before
 * execution, which the error-codes plugin answers as bad input. Every other
 * bound, the depth limit included, is the runner's, in `execute`.
 */
export function useBoundedDocuments(): Plugin {
  return {
    onParse({ parseFn, setParseFn }) {
      setParseFn((source, options) => {
        try {
          return parseFn(source, { ...options, maxTokens: DOCUMENT_LIMITS.maxTokens });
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
