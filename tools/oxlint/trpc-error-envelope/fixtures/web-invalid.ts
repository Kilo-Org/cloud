type ErrorEnvelope = {
  data?: Record<string, unknown>;
  shape?: { data?: Record<string, unknown> };
  code?: string;
  message?: string;
};

declare const error: ErrorEnvelope;
declare const err: ErrorEnvelope;
declare const query: { error: ErrorEnvelope };

export const invalid = [
  error.data?.code, // reported
  error.data.code, // reported
  err.data?.httpStatus, // reported
  query.error?.data?.code, // reported
  query.error?.data?.message, // reported
  query.error?.data?.upstreamCode, // reported
  query.error?.data?.zodError, // reported
  query.error?.data?.billingFailure, // reported
  query.error?.data?.accountBlocked, // reported
  query.error?.data?.accountBlockedReason, // reported
  error.data?.code ?? 'UNKNOWN', // reported
  error.data?.httpStatus || 500, // reported
  error.data?.code ?? error.shape?.data?.message, // reported
  error.data?.code === 'CONFLICT' || error.shape?.data?.httpStatus === 500, // reported
  error.data?.code !== 'NOT_FOUND', // reported
  error?.data?.code, // reported
  (error as { data?: { code?: string } }).data?.code, // reported
  query['error']?.data?.code, // reported
  error.data['code'], // reported
];
