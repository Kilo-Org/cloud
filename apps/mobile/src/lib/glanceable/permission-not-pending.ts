/**
 * The permission answer reached the control plane, which reported the
 * request is no longer pending (`success: false`): nothing was answered, so
 * no caller may ack the raise as answered. Callers refresh pending state.
 */
export class PermissionNotPendingError extends Error {
  readonly kind = 'not_pending' as const;
  constructor() {
    super('Permission request is no longer pending');
    this.name = 'PermissionNotPendingError';
  }
}

export function isPermissionNotPendingError(error: unknown): boolean {
  return (
    error instanceof PermissionNotPendingError ||
    (error instanceof Error && error.name === 'PermissionNotPendingError')
  );
}
