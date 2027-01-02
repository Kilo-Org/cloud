import * as z from 'zod';
import { normalizeOrganizationId } from '@kilocode/app-shared/organizations';

/** Canonical organization ids are lowercase. */
export const canonicalOrganizationId = normalizeOrganizationId;

export function sameOrganizationId(
  left: string | null | undefined,
  right: string | null | undefined
): boolean {
  if (left == null || right == null) return (left ?? null) === (right ?? null);
  return canonicalOrganizationId(left) === canonicalOrganizationId(right);
}

export const canonicalOrganizationIdSchema = z.string().transform(canonicalOrganizationId);

export { canonicalOrganizationIdSchema as canonicalOrganizationUuidSchema } from '@kilocode/app-shared/organizations';
