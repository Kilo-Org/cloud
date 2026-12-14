import { z } from 'zod';
import {
  OrgRoleSchema,
  SourceVersionSchema,
  SsoEnforcementSchema,
  UtsOrganizationNameSchema,
} from './subjects';

/**
 * The organizations a Web account may act in, read live by Web for UTS (Option 1). A third-party
 * consent names the organization it is granted for, so UTS needs the list a person picks from;
 * it holds no membership mirror and asks here.
 */

export const UTS_ORGS_LIST_SCOPE = 'web:uts-orgs.list';
export const UTS_ORGS_LIST_PATH = '/api/internal/uts/orgs/list';

/**
 * The zero-downtime opt-in for the authority-version fields on the `ok` answers of the orgs-list
 * and SSO-resolve reads: a caller that understands `authority_version` (orgs list) and
 * `organization_authority_version` (SSO resolve) sends this header with value `1`, and only then
 * does Web emit the field. Without it the answer is the exact legacy shape, so an un-updated or
 * rolled-back `strictObject` UTS Worker never rejects Web during a Vercel-before-Workers rollout.
 */
export const UTS_AUTHORITY_VERSION_HEADER = 'x-uts-authority-version';

/** The most organizations one answer carries; a picker beyond this lists the first names. */
export const UTS_ORGS_LIST_MAX = 500;

/**
 * The account whose organizations the answer lists: a Web user id, which UTS passes through.
 * `appOrganizationId` narrows the answer to that one organization, which is read by its own key
 * rather than from the capped list, so a membership check never depends on a picker's page size.
 */
export const UtsOrgsListRequestSchema = z.strictObject({
  appUserId: z.string().min(1).max(255),
  appOrganizationId: z.uuid().optional(),
});
export type UtsOrgsListRequest = z.output<typeof UtsOrgsListRequestSchema>;

/**
 * One organization the account effectively belongs to, with the role that membership confers and
 * the SSO enforcement the organization's live policy imposes. `ssoEnforcement` is read from
 * Postgres only: `off` is a policy that does not require SSO, and an unresolvable policy reports
 * `required`, so a picker never offers a weaker sign-in than the organization demands.
 */
export const UtsOrgsListItemSchema = z.strictObject({
  id: z.uuid(),
  name: UtsOrganizationNameSchema,
  role: OrgRoleSchema,
  ssoEnforcement: SsoEnforcementSchema,
});
export type UtsOrgsListItem = z.output<typeof UtsOrgsListItemSchema>;

/**
 * The answer. `ok` carries the sorted list, which is empty for an account in no organization.
 * Its `authority_version` is present only when the caller opted in with
 * {@link UTS_AUTHORITY_VERSION_HEADER}: it is the account's user-stream authority version read in
 * the same snapshot as the memberships (`0` when the account has no version row), so UTS can
 * fence a cached copy of this answer against a later membership write. Without the opt-in the
 * field is omitted entirely and the answer keeps its legacy shape. `not_found` is an account that
 * does not exist or is blocked, which is never an error. `retry` means the live read failed and
 * the same question may succeed later.
 */
export const UtsOrgsListResponseSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('ok'),
    organizations: z.array(UtsOrgsListItemSchema).max(UTS_ORGS_LIST_MAX),
    authority_version: SourceVersionSchema.optional(),
  }),
  z.strictObject({ outcome: z.literal('not_found') }),
  z.strictObject({ outcome: z.literal('retry') }),
]);
export type UtsOrgsListResponse = z.output<typeof UtsOrgsListResponseSchema>;
