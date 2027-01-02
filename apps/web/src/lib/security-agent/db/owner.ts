import { security_findings } from '@kilocode/db/schema';
import { eq, type SQL } from 'drizzle-orm';
import type { SecurityReviewOwner } from '../core/types';
import type { Owner } from '@/lib/owner';

export function ownerFindingPredicate(owner: Owner): SQL {
  return owner.type === 'org'
    ? eq(security_findings.owned_by_organization_id, owner.id)
    : eq(security_findings.owned_by_user_id, owner.id);
}

export function toOwner(owner: SecurityReviewOwner): Owner {
  if ('organizationId' in owner && owner.organizationId) {
    return { type: 'org', id: owner.organizationId };
  }
  if ('userId' in owner && owner.userId) {
    return { type: 'user', id: owner.userId };
  }
  throw new Error('Invalid owner: must have either organizationId or userId');
}
