const SAFE_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

export function errorDetails(error: unknown): {
  name: string;
  status?: number;
  code?: string;
} {
  const record =
    error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
  const rawName =
    error instanceof Error
      ? error.name
      : record !== undefined && typeof record.name === 'string'
        ? record.name
        : typeof error;
  const details: { name: string; status?: number; code?: string } = {
    name: SAFE_ERROR_CODE.test(rawName) ? rawName : 'Error',
  };
  if (
    record !== undefined &&
    typeof record.status === 'number' &&
    Number.isInteger(record.status)
  ) {
    details.status = record.status;
  }
  if (
    record !== undefined &&
    typeof record.code === 'string' &&
    SAFE_ERROR_CODE.test(record.code)
  ) {
    details.code = record.code;
  } else {
    const cause =
      record !== undefined && record.cause !== null && typeof record.cause === 'object'
        ? (record.cause as Record<string, unknown>)
        : undefined;
    if (typeof cause?.code === 'string' && SAFE_ERROR_CODE.test(cause.code)) {
      details.code = cause.code;
    }
  }
  return details;
}
