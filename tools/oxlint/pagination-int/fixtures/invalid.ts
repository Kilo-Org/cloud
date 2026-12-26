import * as z from 'zod';

const limitSchema = z.number().min(1).max(50);

export const direct = z.object({
  limit: z.number().min(1).max(50).default(20), // reported
  offset: z.number().min(0).default(0), // reported
  page: z.number().min(1).default(1), // reported
  pageSize: z.number().max(100), // reported
});

export const rangeMethods = z.object({
  limitGt: z.object({ limit: z.number().gt(0) }), // reported
  offsetGte: z.object({ offset: z.number().gte(0) }), // reported
  pageLt: z.object({ page: z.number().lt(100) }), // reported
  pageSizeLte: z.object({ pageSize: z.number().lte(100) }), // reported
  limitPositive: z.object({ limit: z.number().positive() }), // reported
  offsetNonNegative: z.object({ offset: z.number().nonnegative() }), // reported
  pageNonPositive: z.object({ page: z.number().nonpositive() }), // reported
  pageSizeNegative: z.object({ pageSize: z.number().negative() }), // reported
});

export const coerced = z.object({
  limit: z.coerce.number().min(1).max(50), // reported
  pageSize: z.coerce.number().min(1).max(50).optional().default(20), // reported
});

export const computed = z.object({
  ['limit']: z.number().min(1), // reported
});

export const referenced = z.object({
  limit: limitSchema.optional(), // reported
});
