import 'server-only';

function boundedErrorToken(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value)) return null;
  return value;
}

export function logApprovalUnavailable(stage: string, action: string, error: unknown) {
  const errorName =
    error instanceof Error ? (boundedErrorToken(error.name) ?? 'Error') : 'UnknownError';
  const errorCode =
    error !== null && typeof error === 'object'
      ? boundedErrorToken((error as { code?: unknown }).code)
      : null;
  console.error(
    JSON.stringify({
      event: 'kfactory.workflow_approval.unavailable',
      stage,
      action,
      errorName,
      errorCode,
    })
  );
}
