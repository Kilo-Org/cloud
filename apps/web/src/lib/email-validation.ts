import * as z from 'zod';

const emailSchema = z.string().email();

/** Validate email values with the same rule used by the admin input schemas. */
export function isValidEmail(value: string): boolean {
  return emailSchema.safeParse(value).success;
}
