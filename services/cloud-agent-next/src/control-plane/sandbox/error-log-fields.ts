import { ZodError } from 'zod';

const MAX_LOGGED_ISSUES = 10;

export type ErrorLogFields = {
  errorName: string;
  issues?: { path: string; code: string }[];
};

/**
 * Log fields for an error that can carry credentials. Only the error name is
 * kept, plus the path and code of each schema issue: messages and received
 * values can echo a URL or a token.
 */
export function errorLogFields(error: unknown): ErrorLogFields {
  const errorName = error instanceof Error ? error.name : 'unknown';
  if (!(error instanceof ZodError)) return { errorName };
  return {
    errorName,
    issues: error.issues.slice(0, MAX_LOGGED_ISSUES).map(issue => ({
      path: issue.path.map(String).join('.'),
      code: issue.code,
    })),
  };
}
