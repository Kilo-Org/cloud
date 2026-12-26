import * as z from 'zod';

export const PaginatedSchema = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().min(0).int().default(0),
  page: z.number().min(1).safe().default(1),
  pageSize: z.int().min(1).max(50).default(20),
});

export const UnboundedSchema = z.object({
  limit: z.number(),
  offset: z.number().optional(),
  page: z.number().default(1),
  pageSize: z.number().nullable(),
});

export const NonPaginationSchema = z.object({
  weeks: z.number().min(1).max(52).default(12),
  amountUsd: z.number().positive(),
  count: z.number().gte(0),
});

const fakeSchema = {
  number: () => ({
    min: () => ({}),
    max: () => ({}),
  }),
};

export const NonZodSchema = {
  limit: fakeSchema.number().min(1),
  offset: fakeSchema.number().max(10),
};

export const WrappedSchema = z.object({
  limit: z.number().min(1).int().max(100).optional(),
  page: z.number().int().min(1) as unknown,
});

export const PipedIntSchema = z.object({
  limit: z.number().min(1).pipe(z.int()),
  offset: z.int().min(0).max(100),
});

export const CoercedIntSchema = z.object({
  limit: z.coerce.number().int().min(1).max(50),
  pageSize: z.coerce.number().pipe(z.int()).min(1).max(50),
});

const sessionLimitSchema = z.number().int().min(1).max(50);

export const ReferencedIntSchema = z.object({
  limit: sessionLimitSchema,
});
