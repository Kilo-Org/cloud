import { hasVisibleText } from '../text';
import * as z from 'zod';

/**
 * The longest group name the platform stores and accepts, and the field's
 * `maxLength`. Counts UTF-16 code units, matching `String.prototype.length`
 * and the server's Zod bound.
 */
export const ORGANIZATION_GROUP_NAME_MAX_LENGTH = 80;

/** The longest group description the platform stores and accepts. */
export const ORGANIZATION_GROUP_DESCRIPTION_MAX_LENGTH = 500;

/** The longest group member search query the platform accepts, matching `String.prototype.length`. */
export const ORGANIZATION_GROUP_MEMBER_SEARCH_MAX_LENGTH = 100;

/** The refusal shown wherever organization groups are unavailable on the current plan. */
export const ORGANIZATION_GROUPS_ENTERPRISE_ONLY_MESSAGE =
  'Groups are available to Enterprise organizations.';

export type OrganizationGroupNameError = 'required' | 'tooLong' | null;

/**
 * Whether a plan is entitled to organization groups. Mobile screens, settings
 * rows, the web page, and the server guard all read this one predicate so a
 * client cannot offer a surface the server refuses, or vice versa.
 */
export function isOrganizationGroupsEnabled(plan: string | null | undefined): boolean {
  return plan === 'enterprise';
}

/**
 * The name verdict the form shows, matching `OrganizationGroupNameSchema`:
 * trim, require visible text (zero-width-only is as empty as spaces), then
 * enforce the UTF-16 code-unit bound.
 */
export function getOrganizationGroupNameError(name: string): OrganizationGroupNameError {
  const trimmed = name.trim();
  if (!hasVisibleText(trimmed)) {
    return 'required';
  }
  return trimmed.length > ORGANIZATION_GROUP_NAME_MAX_LENGTH ? 'tooLong' : null;
}

/**
 * A group name a person can read on the row that shows it.
 *
 * `trim()` keeps zero-width and control characters, which would let a name of
 * nothing visible pass the length check and save as a nameless row — the same
 * reason `OrganizationNameSchema` refines with `hasVisibleText`. The order is
 * the organization schema's: trim, then visibility, then the bound.
 */
export const OrganizationGroupNameSchema = z
  .string()
  .trim()
  .refine(hasVisibleText, 'Group name is required')
  .max(
    ORGANIZATION_GROUP_NAME_MAX_LENGTH,
    `Group name must be ${ORGANIZATION_GROUP_NAME_MAX_LENGTH} characters or fewer`
  );

export const OrganizationGroupMetadataSchema = z
  .object({
    name: OrganizationGroupNameSchema,
    description: z.string().max(ORGANIZATION_GROUP_DESCRIPTION_MAX_LENGTH).nullable().optional(),
  })
  .strict();
