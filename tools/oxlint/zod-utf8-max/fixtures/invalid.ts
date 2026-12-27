import * as z from 'zod';
import { z as zod } from 'zod';

const MAX_VALUE_BYTES = 1_024;
const MAX_NAME_BYTES = 256;
const MAX_UTF8_BYTES = 1_024;
const UTF8_BYTE_LENGTH_ERROR = 'too long';
const CONFIG = { maxPayloadBytes: 4_096 };
const LIMITS = { byteLength: 1_024 };

function utf8Length(value: string): number {
  return value.length;
}

export const BasicSchema = z.object({
  value: z.string().max(MAX_VALUE_BYTES), // reported
});

export const ChainedSchema = z.object({
  name: z.string().min(1).max(MAX_NAME_BYTES).trim(), // reported
});

export const AliasedImportSchema = z.object({
  value: zod.string().max(MAX_VALUE_BYTES).optional(), // reported
});

export const LengthOnlyRefinementSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES) // reported
    .refine(candidate => candidate.length <= MAX_VALUE_BYTES),
});

export const UnrelatedRefinementSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES) // reported
    .refine(candidate => candidate.trim().length > 0),
});

export const SuperRefineLengthOnlySchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES) // reported
    .superRefine((candidate, ctx) => {
      if (candidate.length > MAX_VALUE_BYTES) ctx.addIssue({ code: 'custom', message: 'too long' });
    }),
});

export const MemberBudgetSchema = z.object({
  payload: z.string().max(CONFIG.maxPayloadBytes), // reported
});

export const ComputedMemberBudgetSchema = z.object({
  payload: z.string().max(CONFIG['MAX_BYTES']), // reported
});

export const CoercedStringSchema = z.object({
  value: z.coerce.string().max(MAX_VALUE_BYTES), // reported
});

const baseString = z.string();

export const AliasedSchema = z.object({
  value: baseString.max(MAX_VALUE_BYTES), // reported
});

export const MultilineSchema = z.object({
  value: z
    .string()
    .min(1)
    .max(MAX_NAME_BYTES) // reported
    .regex(/^[a-z]+$/),
});

export const Utf8NamedConstantLengthSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES) // reported
    .refine(value => value.length <= MAX_UTF8_BYTES),
});

export const Utf8NamedLocalLengthSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES) // reported
    .refine(value => {
      const byteLength = value.length;
      return byteLength <= MAX_VALUE_BYTES;
    }),
});

export const Utf8NamedOptionsSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES) // reported
    .refine(value => value.length <= MAX_VALUE_BYTES, { message: UTF8_BYTE_LENGTH_ERROR }),
});

export const Utf8MemberCallWithoutValueSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES) // reported
    .refine(value => value.length <= CONFIG.utf8ByteLength()),
});

export const UnrelatedByteLengthPropertySchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES) // reported
    .refine(value => value.length <= LIMITS.byteLength),
});

export const UnusedTextEncoderSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES) // reported
    .refine(value => {
      new TextEncoder();
      return value.length <= MAX_VALUE_BYTES;
    }),
});

export const LocalHelperNameLengthSchema = z.object({
  value: z
    .string()
    .max(MAX_VALUE_BYTES) // reported
    .refine(utf8Length),
});
