import { WORKTREE_REVIEW_PERSISTENCE_TIMEOUT_MS } from './worktree-review-persistence-constants';

export function withWorktreeReviewPersistenceTimeout<T>(
  operation: () => PromiseLike<T> | T,
  timeoutMs: number = WORKTREE_REVIEW_PERSISTENCE_TIMEOUT_MS
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Worktree review persistence timed out.')),
      timeoutMs
    );
    try {
      Promise.resolve(operation()).then(
        value => {
          clearTimeout(timer);
          resolve(value);
        },
        error => {
          clearTimeout(timer);
          reject(error);
        }
      );
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}
