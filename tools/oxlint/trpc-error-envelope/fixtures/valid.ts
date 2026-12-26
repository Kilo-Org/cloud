import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';
import {
  readTrpcErrorEnvelopeData,
  readTrpcErrorEnvelopeField,
} from '@kilocode/app-shared/control-plane';

declare const error: {
  data?: { code?: string; message?: string; httpStatus?: number };
  shape?: { data?: { code?: string; httpStatus?: number } };
  responseBody?: string;
};
declare const cause: { message: string; stack?: string };
declare const record: { data: { code: string; message: string } };
declare const payload: { data: { message?: string } };
declare const shape: { data: { code?: string; message?: string } };
declare const event: { data: { exitCode?: number } };
declare const schema: { safeParse: (value: unknown) => { data?: { message?: string } } };
declare const statusCode: number;

export const helperReads = [
  readCloudAgentErrorFields(error),
  readTrpcErrorEnvelopeData(error),
  readTrpcErrorEnvelopeField(error, 'code'),
];
export const nonErrorReceivers = [
  record.data.code,
  payload.data.message,
  shape.data.code,
  event.data.exitCode,
  statusCode,
];
export const unrelatedErrorFields = [
  error.message,
  error.shape,
  error.responseBody,
  cause.message,
  cause.stack,
];
export const safeParseResult = schema.safeParse(error).data?.message;
const parsedError = schema.safeParse(error);
export const storedSafeParseResult = parsedError.data?.message;
export function writes(error: { data?: { code?: string; message?: string; count?: number } }) {
  error.data = { code: 'MUTATED' };
  error.data.message = 'MUTATED';
  error.data.code = 'MUTATED';
  delete error.data.message;
  delete error?.data?.message;
  error.data.message = 'MUTATED';
  error.data!.message = 'MUTATED';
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
