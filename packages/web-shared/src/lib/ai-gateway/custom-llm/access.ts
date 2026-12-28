import { organization_group_memberships, type User } from '@kilocode/db/schema';
import type { CustomLlmDefinition } from '@kilocode/db/schema-types';
import {
  allowsAnonymousCustomLlm,
  isPublicCustomLlm,
  type CustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { isAnonymousContext, type AnonymousUserContext } from '@kilocode/web-shared/lib/anonymous';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, inArray } from 'drizzle-orm';

export function hasCustomLlmAccess(
  definition: CustomLlmDefinition,
  organizationId: string,
  groupIds: readonly string[]
) {
  return (
    definition.organization_ids?.includes(organizationId) === true ||
    definition.group_ids?.some(groupId => groupIds.includes(groupId)) === true
  );
}

export async function userHasCustomLlmAccess(
  definition: CustomLlmDefinition,
  organizationId: string,
  kiloUserId: string
) {
  if (hasCustomLlmAccess(definition, organizationId, [])) {
    return true;
  }
  if (!definition.group_ids?.length) {
    return false;
  }

  const [membership] = await readDb
    .select({ groupId: organization_group_memberships.group_id })
    .from(organization_group_memberships)
    .where(
      and(
        eq(organization_group_memberships.organization_id, organizationId),
        eq(organization_group_memberships.kilo_user_id, kiloUserId),
        inArray(organization_group_memberships.group_id, definition.group_ids)
      )
    )
    .limit(1);

  return Boolean(membership);
}

export async function isEligibleForCustomLlm(
  customLlm: CustomLlm,
  user: User | AnonymousUserContext,
  organizationId: string | undefined
): Promise<boolean> {
  // An anonymous caller has no balance to bill.
  if (isAnonymousContext(user))
    return (
      allowsAnonymousCustomLlm(customLlm.definition) && (await isFreeModel(customLlm.public_id))
    );
  if (isPublicCustomLlm(customLlm.definition)) return true;
  if (!organizationId) return false;
  return await userHasCustomLlmAccess(customLlm.definition, organizationId, user.id);
}
