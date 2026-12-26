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
  error.shape?.data?.code, // reported
  query.error?.shape?.data?.httpStatus, // reported
  err.shape.data.message, // reported
  (error as { data?: { code?: string } }).data?.code, // reported
  query['error']?.shape?.data?.['upstreamCode'], // reported
  error['data']['code'], // reported
];
