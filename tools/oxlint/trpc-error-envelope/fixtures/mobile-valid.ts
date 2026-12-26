type ErrorEnvelope = {
  data?: Record<string, unknown>;
  shape?: { data?: Record<string, unknown> };
  code?: string;
  message?: string;
};

declare const error: ErrorEnvelope;
declare const response: ErrorEnvelope;
declare const other: ErrorEnvelope;
declare const shape: { data: { code?: string } };
declare const parsed: { data: { code?: string } };
declare const readTrpcErrorField: (value: unknown, field: string) => string | undefined;
declare const readTrpcErrorEnvelopeData: (value: unknown) => { code?: string } | undefined;
declare const readTrpcErrorEnvelopeField: (value: unknown, field: string) => unknown;

export const valid = [
  readTrpcErrorField(error, 'code'),
  readTrpcErrorEnvelopeData(error)?.code,
  readTrpcErrorEnvelopeField(error, 'httpStatus'),
  response.data?.code,
  other.data?.httpStatus,
  shape.data.code,
  parsed.data.code,
  error.data?.unknownField,
  error.data?.isRetryable,
  error.message,
  error.code,
];
