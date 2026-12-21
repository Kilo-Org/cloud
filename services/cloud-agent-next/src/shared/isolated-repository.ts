import { z } from 'zod';

export const isolatedRepositoryPolicy = z.literal('isolated-read-only');

export const isolatedReadOnlyRepositorySchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9._-]{1,100}$/i)
  .refine(value => {
    const owner = value.slice(0, value.indexOf('/'));
    return value === value.trim() && !owner.includes('--') && !/\/(?:\.|\.\.)$|\.git$/i.test(value);
  });
