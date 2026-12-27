import { runBoundedStages } from '../run-bounded-stages';

export const OSS_CSV_CONCURRENCY = 5;
export const OSS_CSV_EMAIL_CONCURRENCY = 5;

export type OssCsvEnrollmentTask<TResult> = {
  result: TResult;
  emailTask?: () => Promise<void>;
};

export type RunOssCsvEnrollmentOptions<TRow, TResult> = {
  rows: readonly TRow[];
  getRepositoryKey: (row: TRow) => string | null;
  getNormalizedEmail: (row: TRow) => string;
  createInvalidRowResult: (row: TRow) => TResult;
  createErrorRowResult: (row: TRow, error: unknown) => TResult;
  prefetchExistingUserIds: (emails: readonly string[]) => Promise<Map<string, string>>;
  enrollValidRow: (
    row: TRow,
    existingUserId: string | null
  ) => Promise<OssCsvEnrollmentTask<TResult>>;
  onEmailError?: (error: unknown, row: TRow) => void;
  enrollConcurrency?: number;
  emailConcurrency?: number;
};

/**
 * Enrolls CSV rows with bounded concurrency while preserving input order.
 *
 * Rows sharing a repository key run sequentially in input order so in-upload
 * duplicates keep first-row-wins semantics; distinct repositories run in
 * parallel. Existing users are prefetched once for all valid rows. Post-commit
 * invite emails are dispatched only after every row's enrollment stage settles.
 */
export async function runOssCsvEnrollment<TRow, TResult>(
  options: RunOssCsvEnrollmentOptions<TRow, TResult>
): Promise<TResult[]> {
  const {
    rows,
    getRepositoryKey,
    getNormalizedEmail,
    createInvalidRowResult,
    createErrorRowResult,
    prefetchExistingUserIds,
    enrollValidRow,
    onEmailError,
    enrollConcurrency = OSS_CSV_CONCURRENCY,
    emailConcurrency = OSS_CSV_EMAIL_CONCURRENCY,
  } = options;

  const results = new Array<TResult>(rows.length);
  const groups = new Map<string, Array<{ index: number; row: TRow }>>();
  const uniqueEmails = new Set<string>();

  rows.forEach((row, index) => {
    const repositoryKey = getRepositoryKey(row);
    if (repositoryKey === null) {
      results[index] = createInvalidRowResult(row);
      return;
    }
    const group = groups.get(repositoryKey);
    if (group) {
      group.push({ index, row });
    } else {
      groups.set(repositoryKey, [{ index, row }]);
    }
    uniqueEmails.add(getNormalizedEmail(row));
  });

  const existingUserIds =
    uniqueEmails.size > 0
      ? await prefetchExistingUserIds([...uniqueEmails])
      : new Map<string, string>();

  const emailTasks = new Map<number, { row: TRow; task: () => Promise<void> }>();
  const enrollmentStages = [...groups.values()].map(entries => async () => {
    for (const { index, row } of entries) {
      try {
        const { result, emailTask } = await enrollValidRow(
          row,
          existingUserIds.get(getNormalizedEmail(row)) ?? null
        );
        results[index] = result;
        if (emailTask) {
          emailTasks.set(index, { row, task: emailTask });
        }
      } catch (error) {
        results[index] = createErrorRowResult(row, error);
      }
    }
  });

  await runBoundedStages(enrollmentStages, enrollConcurrency);

  const orderedEmailTasks = rows.flatMap((row, index) => {
    const entry = emailTasks.get(index);
    return entry ? [entry] : [];
  });
  if (orderedEmailTasks.length > 0) {
    await runBoundedStages(
      orderedEmailTasks.map(({ row, task }) => async () => {
        try {
          await task();
        } catch (error) {
          onEmailError?.(error, row);
        }
      }),
      emailConcurrency
    );
  }

  return results;
}
