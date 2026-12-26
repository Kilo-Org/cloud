import * as z from 'zod';

/**
 * An organization id validated as a UUID and canonicalized to the lowercase
 * spelling the database stores. Validating first and lowercasing in one schema
 * keeps the JSON Schema / OpenAPI `uuid` format metadata intact.
 */
export const canonicalOrganizationIdSchema = z.uuid().toLowerCase();

/**
 * Returns the canonical lowercase UUID for a valid UUID, or the value unchanged
 * when it is not a UUID. Malformed identifiers therefore fail closed instead of
 * being normalized into an unintended match.
 */
export function canonicalOrganizationId(value: string): string {
  return canonicalOrganizationIdSchema.safeParse(value).data ?? value;
}
