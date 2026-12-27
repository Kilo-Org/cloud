import * as z from 'zod';
import { z as zod } from 'zod';

const MAX_VALUE_BYTES = 1_024;
const MAX_ITEMS = 100;

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function utf8ByteLengthWithin(value: string, maxBytes: number): boolean {
  return utf8ByteLength(value) <= maxBytes;
}

function isWithinUtf8ByteLength(value: string, maxBytes: number): boolean {
  return new TextEncoder().encode(value).byteLength <= maxBytes;
}

function utf8ByteLengthValid(value: string): boolean {
  return new TextEncoder().encode(value).byteLength <= MAX_VALUE_BYTES;
}

const helpers = {
  isWithinUtf8ByteLength(value: string, maxBytes: number): boolean {
    return new TextEncoder().encode(value).byteLength <= maxBytes;
  },
};

export const EncoderByteLengthSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES)
    .refine(value => new TextEncoder().encode(value).byteLength <= MAX_VALUE_BYTES),
});

export const EncoderLengthSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES)
    .refine(value => new TextEncoder().encode(value).length <= MAX_VALUE_BYTES),
});

export const BufferByteLengthSchema = z.object({
  value: zod
    .string()
    .max(MAX_VALUE_BYTES)
    .superRefine((value, ctx) => {
      if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) {
        ctx.addIssue({ code: 'custom', message: 'too long' });
      }
    }),
});

export const HelperRefinementSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES)
    .refine(value => utf8ByteLengthWithin(value, MAX_VALUE_BYTES)),
});

export const AlternateHelperSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES)
    .refine(value => isWithinUtf8ByteLength(value, MAX_VALUE_BYTES)),
});

export const LocalFunctionRefinementSchema = z.object({
  value: z.string().max(MAX_VALUE_BYTES).refine(utf8ByteLengthValid),
});

export const MemberHelperRefinementSchema = z.object({
  value: z.string().max(MAX_VALUE_BYTES).refine(helpers.isWithinUtf8ByteLength),
});

const refinedBase = z
  .string()
  .refine(value => new TextEncoder().encode(value).byteLength <= MAX_VALUE_BYTES);

export const AliasedRefinedBaseSchema = z.object({
  value: refinedBase.max(MAX_VALUE_BYTES),
});

export const WrappedRefinementSchema = z.object({
  value: (z.string().max(MAX_VALUE_BYTES) as z.ZodString).refine(
    value => new TextEncoder().encode(value).byteLength <= MAX_VALUE_BYTES
  ),
});

export const WrappedNonNullRefinementSchema = z.object({
  // oxlint-disable-next-line typescript/no-non-null-assertion -- valid fixture exercises TS non-null wrappers
  value: z
    .string()
    .max(MAX_VALUE_BYTES)!
    .refine(value => new TextEncoder().encode(value).byteLength <= MAX_VALUE_BYTES),
});

export const NonByteMaxSchema = z.object({
  value: z.string().max(128),
  label: z.string().max(MAX_ITEMS),
});

export const NonStringSchema = z.object({
  size: z.number().int().nonnegative().max(MAX_VALUE_BYTES),
  sizes: z.array(z.number()).max(MAX_VALUE_BYTES),
});

export const ArrayOfStringsSchema = z.object({
  values: z.string().array().max(MAX_VALUE_BYTES),
  numbers: z.array(z.number()).max(MAX_VALUE_BYTES),
});

export const NonZodSchema = {
  math: Math.max(MAX_VALUE_BYTES, 0),
  fake: {
    string: () => ({
      max: (_limit: number) => ({}),
    }),
  },
};

export const NonZodChainSchema = {
  value: NonZodSchema.fake.string().max(MAX_VALUE_BYTES),
};
