import { z } from 'zod';

export const isolatedRepositoryPolicy = z.literal('isolated-read-only');

/**
 * Case-insensitive by character class rather than the `/i` flag so the published JSON Schema
 * `pattern` (which has no flags) accepts the same mixed-case names as runtime parsing.
 */
export const isolatedReadOnlyRepositorySchema = z
  .string()
  .regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?\/[a-zA-Z0-9._-]{1,100}$/)
  .refine(value => {
    const owner = value.slice(0, value.indexOf('/'));
    return value === value.trim() && !owner.includes('--') && !/\/(?:\.|\.\.)$|\.git$/i.test(value);
  });
