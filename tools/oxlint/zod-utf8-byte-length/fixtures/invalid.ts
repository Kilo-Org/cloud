import { z } from 'zod';
import * as zod from 'zod';

const BYTES = 8;
const ONE_BYTE = 1;
const MAX_BYTES = 16;
const SQL_MAX_BYTES = 32;

export const plain = z.string().max(MAX_BYTES); // reported
export const bareBytes = z.string().max(BYTES); // reported
export const singularByte = z.string().max(ONE_BYTE); // reported
export const namespace = zod.string().max(MAX_BYTES); // reported
export const trimmed = z.string().trim().min(1).max(SQL_MAX_BYTES); // reported
export const optional = z.string().max(MAX_BYTES).optional(); // reported

export const nullable = z
  .string()
  .max(MAX_BYTES) // reported
  .nullable();

export const lengthRefine = z
  .string()
  .max(MAX_BYTES) // reported
  .refine(value => value.length <= MAX_BYTES);

export const lengthSuperRefine = z
  .string()
  .max(MAX_BYTES) // reported
  .superRefine((value, context) => {
    if (value.length > MAX_BYTES) {
      context.addIssue({ code: 'custom', message: 'Too long' });
    }
  });

export const nested = z.object({
  sql: z.string().max(SQL_MAX_BYTES), // reported
});

export const utf8InOptionsOnly = z
  .string()
  .max(MAX_BYTES) // reported
  .refine(value => value.length <= MAX_BYTES, {
    message: `limit is ${new TextEncoder().encode('x').byteLength} bytes`,
  });

const spreadRefineArgs = [
  (value: string) => value.length <= MAX_BYTES,
  { message: 'utf8 byteLength' },
] as const;
export const spreadRefine = z
  .string()
  .max(MAX_BYTES) // reported
  .refine(...spreadRefineArgs);

export const nonUtf8BufferLengthRefine = z
  .string()
  .max(MAX_BYTES) // reported
  .refine(value => Buffer.from(value, 'latin1').length <= MAX_BYTES);
