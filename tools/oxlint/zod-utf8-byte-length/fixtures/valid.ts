import { z } from 'zod';
import * as zod from 'zod';

const MAX_BYTES = 16;
const MAX_LENGTH = 16;

declare function byteLength(value: string): number;
declare function utf8ByteLengthWithin(value: string, maxBytes: number): boolean;
declare const notZod: { string: () => { max: (value: number) => unknown } };

export const textEncoderRefine = z
  .string()
  .max(MAX_BYTES)
  .refine(value => new TextEncoder().encode(value).byteLength <= MAX_BYTES);

export const bufferRefine = z
  .string()
  .max(MAX_BYTES)
  .refine(value => Buffer.byteLength(value, 'utf8') <= MAX_BYTES);

export const helperRefine = z
  .string()
  .max(MAX_BYTES)
  .refine(value => utf8ByteLengthWithin(value, MAX_BYTES));

export const namedCallRefine = z
  .string()
  .max(MAX_BYTES)
  .refine(value => byteLength(value) <= MAX_BYTES);

export const superRefineWithByteLength = z
  .string()
  .max(MAX_BYTES)
  .superRefine((value, context) => {
    if (new TextEncoder().encode(value).byteLength > MAX_BYTES) {
      context.addIssue({ code: 'custom', message: 'Too long' });
    }
  });

export const refineAboveNullable = z
  .string()
  .max(MAX_BYTES)
  .nullable()
  .refine(value => value === null || new TextEncoder().encode(value).byteLength <= MAX_BYTES);

export const refineBelowMax = z
  .string()
  .refine(value => new TextEncoder().encode(value).byteLength <= MAX_BYTES)
  .max(MAX_BYTES);

export const namespaceCompliant = zod
  .string()
  .max(MAX_BYTES)
  .refine(value => new TextEncoder().encode(value).byteLength <= MAX_BYTES);

export const textEncoderLengthRefine = z
  .string()
  .max(MAX_BYTES)
  .refine(value => new TextEncoder().encode(value).length <= MAX_BYTES);

const textEncoder = new TextEncoder();
export const storedTextEncoderLengthRefine = z
  .string()
  .max(MAX_BYTES)
  .refine(value => textEncoder.encode(value).length <= MAX_BYTES);

export const bufferFromLengthRefine = z
  .string()
  .max(MAX_BYTES)
  .refine(value => Buffer.from(value, 'utf8').length <= MAX_BYTES);

export const bufferFromDefaultEncodingLengthRefine = z
  .string()
  .max(MAX_BYTES)
  .refine(value => Buffer.from(value).length <= MAX_BYTES);

export const numberMax = z.number().max(MAX_BYTES);
export const nonByteLimit = z.string().max(MAX_LENGTH);
export const nonByteLimitWithLengthRefine = z
  .string()
  .max(MAX_LENGTH)
  .refine(value => value.length <= MAX_LENGTH);
export const noMax = z
  .string()
  .min(1)
  .refine(value => value.length > 0);
export const nonZodString = notZod.string().max(MAX_BYTES);
