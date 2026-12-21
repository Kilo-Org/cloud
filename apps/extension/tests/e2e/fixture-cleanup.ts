export type FixtureCleanup = () => Promise<void>;

const invokeCleanup = async (cleanup: FixtureCleanup): Promise<void> => {
  await cleanup();
};

/**
 * Runs every cleanup even when one rejects, then surfaces any rejection instead of discarding
 * it. When the test body failed, an `AggregateError` carries the original error first so the
 * cleanup failure is reported without replacing it.
 */
export const runFixtureCleanups = async (
  cleanups: readonly FixtureCleanup[],
  bodyError?: { readonly error: unknown }
): Promise<void> => {
  const results = await Promise.allSettled(cleanups.map(cleanup => invokeCleanup(cleanup)));
  const failures: unknown[] = [];
  for (const result of results) {
    if (result.status === 'rejected') {
      failures.push(result.reason);
    }
  }
  if (failures.length === 0) {
    return;
  }
  if (bodyError !== undefined) {
    throw new AggregateError(
      [bodyError.error, ...failures],
      `test failed and ${String(failures.length)} cleanup(s) failed`
    );
  }
  const [firstFailure] = failures;
  if (failures.length === 1 && firstFailure instanceof Error) {
    throw firstFailure;
  }
  throw new AggregateError(
    failures.map(reason => (reason instanceof Error ? reason : new Error(String(reason)))),
    `${String(failures.length)} cleanup(s) failed`
  );
};

/**
 * Runs a test body with cleanups, failing the test when a cleanup rejects while preserving any
 * body error in the reported `AggregateError`.
 */
export const withFixtureCleanups = async <Result>(
  run: (cleanups: FixtureCleanup[]) => Promise<Result>
): Promise<Result> => {
  const cleanups: FixtureCleanup[] = [];
  let bodyError: { readonly error: unknown } | undefined = undefined;
  try {
    return await run(cleanups);
  } catch (error) {
    bodyError = { error };
    throw error;
  } finally {
    await runFixtureCleanups(cleanups, bodyError);
  }
};
