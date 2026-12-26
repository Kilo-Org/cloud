import * as z from 'zod';

/**
 * A canonical organization identifier bound: accepts any case spelling of a UUID and emits the
 * lowercase hyphenated form PostgreSQL stores and compares. Whitespace is rejected, not trimmed.
 */
export const canonicalOrganizationIdSchema = z.uuid().toLowerCase();

/**
 * Lowercases an organization identifier without rejecting legacy non-UUID identifiers. Callers
 * that require a UUID validate with {@link canonicalOrganizationIdSchema} first.
 */
export function normalizeOrganizationId(organizationId: string): string {
  return organizationId.toLowerCase();
}
