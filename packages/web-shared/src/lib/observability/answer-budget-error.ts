/**
 * An answer budget is the time one control-plane answer may take before its
 * caller gives up on it. A phase that runs out has not answered at all, so the
 * caller retries it: the expiry is an overload signal, not a defect.
 *
 * The phase reports the expiry in its own structured Axiom event, which is what
 * keeps it countable, and names its error with this name. The server Sentry
 * initializer drops that class of error: during a burst one slow read otherwise
 * becomes an unhandled issue per request, and every one of those requests is
 * expected to retry. Any other error keeps its own report, so unexpected
 * failures stay visible.
 */
export const ANSWER_BUDGET_ERROR_NAME = 'AnswerBudgetError';

/** True when the error, or any error it wraps as a cause, is an answer budget expiry. */
export function isAnswerBudgetError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    if (current.name === ANSWER_BUDGET_ERROR_NAME) {
      return true;
    }
    seen.add(current);
    current = current.cause;
  }
  return false;
}
