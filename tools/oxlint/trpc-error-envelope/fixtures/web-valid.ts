type ErrorEnvelope = {
  data?: Record<string, unknown>;
  shape?: { data?: Record<string, unknown> };
  code?: string;
  message?: string;
};

declare const error: ErrorEnvelope;
declare const err: ErrorEnvelope;
declare const query: { error: ErrorEnvelope };
declare const response: ErrorEnvelope;
declare const other: ErrorEnvelope;
declare const readCloudAgentErrorFields: (value: unknown) => { code?: string };

export const valid = [
  error.data?.code ?? error.shape?.data?.code,
  error.shape?.data?.code ?? error.data?.code,
  error.data?.httpStatus ?? error.shape?.data?.httpStatus,
  err.data?.message || err.shape?.data?.message,
  query.error?.data?.code ?? query.error?.shape?.data?.code,
  query.error?.data?.code === 'CONFLICT' || query.error?.shape?.data?.code === 'CONFLICT',
  query.error?.data?.code === 'NOT_FOUND' || query.error?.shape?.data?.code === 'NOT_FOUND',
  (error.data?.code ?? error.shape?.data?.code) === 'FORBIDDEN',
  error.shape?.data?.code,
  readCloudAgentErrorFields(error).code,
  response.data?.code,
  other.data?.httpStatus,
  error.message,
  error.code,
  error.data?.unknownField,
  error.shape?.data?.unknownField,
];
