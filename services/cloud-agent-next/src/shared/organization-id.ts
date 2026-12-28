import * as z from 'zod';

/** Canonical organization ids are lowercase. */
export function canonicalOrganizationId(organizationId: string): string {
  return organizationId.toLowerCase();
}

export function sameOrganizationId(
  left: string | null | undefined,
  right: string | null | undefined
): boolean {
  const leftId = left ?? null;
  const rightId = right ?? null;
  if (leftId === null || rightId === null) return leftId === rightId;
  return leftId.toLowerCase() === rightId.toLowerCase();
}

export const canonicalOrganizationIdSchema = z.string().transform(canonicalOrganizationId);

export const canonicalOrganizationUuidSchema = z.uuid().transform(canonicalOrganizationId);
