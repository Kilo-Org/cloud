import { readTrpcErrorEnvelopeField } from '@kilocode/app-shared/control-plane';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';
import { getQueryErrorCode } from '@/lib/trpc/query-error';

declare const error: {
  data?: { code?: string; message?: string; upstreamCode?: string; httpStatus?: number };
  shape?: {
    data?: { code?: string; message?: string; upstreamCode?: string; httpStatus?: number };
  };
  responseBody?: string;
};
declare const record: {
  data: { code: string; message: string; upstreamCode?: string; httpStatus?: number };
};
declare const result: { data: { code?: string; httpStatus?: number } };
declare const payload: { data: { message?: string; upstreamCode?: string } };
declare const shape: { data: { code?: string; message?: string; httpStatus?: number } };
declare const schema: {
  safeParse: (value: unknown) => { data?: { message?: string; httpStatus?: number } };
};
declare const statusCode: number;

export const helperReads = [
  readTrpcErrorEnvelopeField(error, 'code'),
  readTrpcErrorEnvelopeField(error, 'message'),
  readTrpcErrorEnvelopeField(error, 'upstreamCode'),
  readTrpcErrorEnvelopeField(error, 'httpStatus'),
  readCloudAgentErrorFields(error),
  getQueryErrorCode(error),
];
export const nonErrorReceivers = [
  record.data.code,
  record.data.message,
  record.data.upstreamCode,
  record.data.httpStatus,
  result.data.code,
  result.data.httpStatus,
  payload.data.message,
  payload.data.upstreamCode,
  shape.data.code,
  shape.data.message,
  shape.data.httpStatus,
];
export const safeParseResult = schema.safeParse(error).data?.message;
export const safeParseStatus = schema.safeParse(error).data?.httpStatus;
const parsedError = schema.safeParse(error);
export const storedSafeParseResult = parsedError.data?.message;
export const storedSafeParseStatus = parsedError.data?.httpStatus;
export const unrelatedErrorFields = [
  error.data?.toString,
  error.data?.zodError,
  error.shape?.data,
  error.shape?.data?.zodError,
  error.responseBody,
  statusCode,
];
export function writes(error: {
  data?: {
    code?: string;
    message?: string;
    upstreamCode?: string;
    httpStatus?: number;
    count?: number;
  };
}) {
  error.data = { code: 'MUTATED' };
  error.data.message = 'MUTATED';
  error.data.code = 'MUTATED';
  error.data.httpStatus = 500;
  delete error.data.message;
  delete error?.data?.upstreamCode;
  error.data.count = (error.data.count ?? 0) + 1;
  delete error?.data?.message;
  (error.data.code as unknown as number)++;
  error.data.code! = 'MUTATED';
  (error.data.code as string) = 'MUTATED';
  ({ message: error.data.message } = { message: 'MUTATED' });
  ({ message: error.data.message = 'MUTATED' } = { message: 'MUTATED' });
  [...error.data.message] = ['MUTATED'];
  [error.data.message] = ['MUTATED'];
  for (error.data.message of ['MUTATED']) {
    // write target
  }
  for ({ message: error.data.message } of [{ message: 'MUTATED' }]) {
    // write target
  }
}
