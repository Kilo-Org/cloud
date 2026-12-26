import * as z from 'zod';
import { z as zod } from 'zod';

export const SearchSchema = z.object({
  limit: z.number().min(1).max(50).default(20), // reported
  offset: z.number().min(0).default(0), // reported
  page: z.number().min(1).default(1), // reported
  pageSize: z.number().positive().max(100), // reported
});

export const RangeSchema = z.object({
  limit: z.number().gte(1).lte(100), // reported
  offset: z.number().nonnegative(), // reported
  page: z.number().gt(0).lt(10), // reported
});

export const MultilineSchema = z.strictObject({
  limit: z // reported
    .number()
    .min(1)
    .max(100)
    .optional(),
  pageSize: z.number().max(50).default(20), // reported
});

export const NamespaceAndQuotedSchema = z.object({
  page: z.number().min(1), // reported
  limit: zod.number().min(1), // reported
});

export const PipedSchema = z.object({
  limit: z.number().min(1).pipe(z.number()), // reported
});

const rawLimit = z.number().min(1).max(50);

export const ReferencedLimitSchema = z.object({
  limit: rawLimit, // reported
});

export const ListLimitSchema = z.number().min(1).max(50); // reported

export const CoercedSchema = z.object({
  limit: z.coerce.number().min(1).max(50), // reported
  offset: z.coerce.number().positive(), // reported
});
