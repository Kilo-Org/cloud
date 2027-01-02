export const MAX_ERROR_ATTRIBUTION_LENGTH = 64;

function boundedToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_ERROR_ATTRIBUTION_LENGTH);
}

export function classifyError(error: unknown): { errorClass: string; errorCode?: string } {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : undefined;
  const errorClass =
    boundedToken(error instanceof Error ? error.name : undefined) ??
    boundedToken(record?.constructor?.name) ??
    typeof error;
  const errorCode = boundedToken(record?.code);
  return errorCode === undefined ? { errorClass } : { errorClass, errorCode };
}
