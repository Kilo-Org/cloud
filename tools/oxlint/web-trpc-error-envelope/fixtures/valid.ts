import { getQueryErrorCode } from '@/lib/trpc/query-error';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';

declare const error: {
  data?: { code?: string; message?: string; upstreamCode?: string; httpStatus?: number };
  shape?: { data?: { code?: string; httpStatus?: number } };
  responseBody?: string;
};
declare const record: {
  data: { code: string; message: string; upstreamCode?: string; httpStatus?: number };
};
declare const result: { data: { code?: string } };
declare const payload: { data: { message?: string } };
declare const shape: { data: { code?: string; message?: string; httpStatus?: number } };
declare const schema: { safeParse: (value: unknown) => { data?: { message?: string } } };
declare const statusCode: number;

export const helperReads = [
  getQueryErrorCode(error),
  readCloudAgentErrorFields(error).code,
  readCloudAgentErrorFields(error).httpStatus,
];
export const nonErrorReceivers = [
  record.data.code,
  record.data.message,
  record.data.upstreamCode,
  record.data.httpStatus,
  result.data.code,
  payload.data.message,
  shape.data.code,
  shape.data.message,
  shape.data.httpStatus,
];
export const safeParseResult = schema.safeParse(error).data?.message;
const parsedError = schema.safeParse(error);
export const storedSafeParseResult = parsedError.data?.message;
export const unrelatedErrorFields = [
  error.data?.toString,
  error.shape?.data,
  error.responseBody,
  statusCode,
];
export function writes(error: {
  data?: { code?: string; message?: string; httpStatus?: number; count?: number };
}) {
  error.data = { code: 'MUTATED' };
  error.data.message = 'MUTATED';
  error.data.code = 'MUTATED';
  error.data.httpStatus = 500;
  delete error.data.message;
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
