import * as z from 'zod';

export const intBounded = z.object({
  limit: z.number().int().min(1).max(50),
  offset: z.number().min(0).int().default(0),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).int().optional().default(20),
});

export const unbounded = z.object({
  limit: z.number(),
  offset: z.number().default(0),
  page: z.coerce.number().optional(),
  pageSize: z.number(),
});

export const pipeWrappers = z.object({
  limit: z.coerce.number().pipe(z.number().min(1).max(50)),
  pageSize: z.number().pipe(z.number().int().min(1).max(50)),
});

export const nonPagination = z.object({
  temperature: z.number().min(0).max(2),
  score: z.number().gte(0).lte(100),
  amount: z.number().min(0).default(0),
});

const notZod = {
  number: () => ({ min: () => ({ max: () => ({}) }) }),
};

export const nonZodNumbers = z.object({
  limit: notZod.number().min(1).max(50),
  page: z.string().min(1).max(10),
});
