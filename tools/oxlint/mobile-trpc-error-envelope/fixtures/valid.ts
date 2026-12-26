import { readTrpcErrorField } from '@/lib/trpc-error';

declare const error: {
  data?: { code?: string; message?: string; upstreamCode?: string };
  shape?: { data?: { code?: string } };
  responseBody?: string;
};
declare const record: { data: { code: string; message: string; upstreamCode?: string } };
declare const result: { data: { code?: string } };
declare const payload: { data: { message?: string } };
declare const shape: { data: { code?: string; message?: string } };
declare const schema: { safeParse: (value: unknown) => { data?: { message?: string } } };
declare const statusCode: number;

export const helperReads = [
  readTrpcErrorField(error, 'code'),
  readTrpcErrorField(error, 'message'),
  readTrpcErrorField(error, 'upstreamCode'),
];
export const nonErrorReceivers = [
  record.data.code,
  record.data.message,
  record.data.upstreamCode,
  result.data.code,
  payload.data.message,
  shape.data.code,
  shape.data.message,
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
export function writes(error: { data?: { code?: string; message?: string; count?: number } }) {
  error.data = { code: 'MUTATED' };
  error.data.message = 'MUTATED';
  error.data.code = 'MUTATED';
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
