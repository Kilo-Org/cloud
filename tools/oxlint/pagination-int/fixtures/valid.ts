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
  limit: z.coerce.number().pipe(z.number().int().min(1).max(50)),
  pageSize: z.number().pipe(z.number().int().min(1).max(50)),
});

export const wrapped = z.object({
  limit: z.optional(z.number().int().min(1).max(50)),
  offset: z.nullable(z.number().int().min(0)),
});

const useInt = true;
const useOther = false;

export const conditional = z.object({
  limit: useInt ? z.number().int().min(1) : z.coerce.number().int().max(50),
  offset: z.number().int().min(1) ?? z.number().int().min(0),
});

export const arraySchema = z.object({
  limit: z.number().min(1).max(50).array(),
});

const dynamicField = 'temperature';
const scoreKey = 'score';

export const dynamicKeys = z.object({
  [dynamicField]: z.number().min(1).max(50),
  [scoreKey]: z.number().min(1).max(50),
});

let reassigned = z.number().min(1).int();
reassigned = z.number().min(1).max(50);

export const reassignedSchema = z.object({
  limit: reassigned,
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
