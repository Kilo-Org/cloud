import {
  createSurfaceFeedbackStore,
  type SurfaceAttempt,
  type SurfaceFeedbackSnapshot,
} from '@/lib/surface-feedback';

/**
 * A refused or thrown start never files a phase: the toast owns the copy and
 * the row renders only its pending phase, so the admission is released instead
 * of settled.
 */
export type TodoStartFailure = { readonly kind: 'start-failed' };

const starts = createSurfaceFeedbackStore<string, TodoStartFailure>();

/** The app-scoped in-flight admissions, shared by every to-do surface. */
export type TodoStartsSnapshot = SurfaceFeedbackSnapshot<string, TodoStartFailure>;

/** Admit one start for a to-do; null while one is already in flight anywhere. */
export function beginTodoStart(todoId: string): SurfaceAttempt<TodoStartFailure> | null {
  return starts.begin(todoId);
}

/** `useSyncExternalStore` subscribe for the shared in-flight admissions. */
export function subscribeTodoStarts(listener: () => void): () => void {
  return starts.subscribe(listener);
}

/** Stable snapshot for `useSyncExternalStore`; `states` holds only non-idle phases. */
export function getTodoStartsSnapshot(): TodoStartsSnapshot {
  return starts.getSnapshot();
}

/** Clear every admission and invalidate in-flight attempt tokens at an account boundary. */
export function clearTodoStarts(): void {
  starts.invalidateAll();
}
