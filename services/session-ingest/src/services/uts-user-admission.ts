import { getWorkerDb } from '@kilocode/db/client';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils';
import { readInteractiveOrganizationAccess } from '@kilocode/worker-utils/organization-sso';
import { isInteractiveUserUtsGrant } from '@kilocode/uts-contracts';

import { readKiloUserPepper } from './kilo-user-pepper';
import { describeDbFailure, isDbFailureReported } from '../util/db-failure';

/** The outcome of the shared verified-UTS admission policy. */
export type UtsUserAdmission =
  | { kind: 'admitted' }
  | { kind: 'account_refused' }
  | { kind: 'organization_refused' }
  | { kind: 'sso_required' }
  | { kind: 'expired' }
  | { kind: 'unavailable' };

/**
 * The verified claim fields the admission policy reads. Both the verifier's decoded claims and
 * the strict UTS contract assign to this structural subset.
 */
type VerifiedUtsAdmissionClaims = {
  exp: number;
  org?: string | null | undefined;
  sso_org?: string | undefined;
  amr?: readonly string[] | undefined;
  act?: unknown;
  req?: unknown;
  bot_user?: unknown;
  workflow_grant?: unknown;
  sandbox_grant?: unknown;
  automation_runtime?: unknown;
};

type OrganizationAccess = 'admitted' | 'not_member' | 'sso_required';

type AdmissionFailureStage = 'account_read' | 'organization_access_read';

function reportAdmissionFailure(stage: AdmissionFailureStage, error: unknown): void {
  if (isDbFailureReported(error)) return;
  console.error({
    event: 'uts_user_admission_unavailable',
    stage,
    ...describeDbFailure(error),
  });
}

/**
 * The one admission policy for a verified UTS user grant: the account must exist and not be
 * blocked, an organization-scoped grant must still hold live access to its organization, and
 * the token's exact expiry must not have passed. Every route maps the outcome to its own wire
 * response instead of re-running any of these checks.
 *
 * The account read and the organization check are independent, so they overlap; the account
 * answer always decides first, and a rejected organization check is kept observed so an early
 * account refusal can never surface it as an unhandled rejection. Unavailability of either read
 * is reported once as `unavailable`, with a bounded structured log for failures not already
 * attributed by the database layer.
 */
export async function admitVerifiedUtsUser(params: {
  connectionString: string;
  userId: string;
  organizationId: string | null;
  claims: VerifiedUtsAdmissionClaims;
}): Promise<UtsUserAdmission> {
  const { connectionString, userId, organizationId, claims } = params;
  if (claims.exp * 1000 <= Date.now()) return { kind: 'expired' };

  const accountPromise = readKiloUserPepper(connectionString, userId);
  let organizationPromise: Promise<OrganizationAccess> | null = null;
  if (organizationId !== null) {
    try {
      organizationPromise = isInteractiveUserUtsGrant(claims)
        ? readInteractiveOrganizationAccess(
            getWorkerDb(connectionString, { statement_timeout: 2_000 }),
            {
              kiloUserId: userId,
              organizationId,
              amr: claims.amr,
              ...(claims.org !== undefined && { tokenOrganizationId: claims.org }),
              ...(claims.sso_org !== undefined && { ssoOrganizationId: claims.sso_org }),
            }
          )
        : hasEffectiveOrganizationAccess(getWorkerDb(connectionString), {
            kiloUserId: userId,
            organizationId,
          }).then(admitted => (admitted ? 'admitted' : 'not_member'));
    } catch (error) {
      organizationPromise = Promise.reject(error);
    }
    void organizationPromise.catch(error => {
      reportAdmissionFailure('organization_access_read', error);
    });
  }

  let account;
  try {
    account = await accountPromise;
  } catch (error) {
    reportAdmissionFailure('account_read', error);
    return { kind: 'unavailable' };
  }
  if (!account || account.blocked) return { kind: 'account_refused' };

  if (organizationPromise) {
    let access: OrganizationAccess;
    try {
      access = await organizationPromise;
    } catch {
      return { kind: 'unavailable' };
    }
    if (access === 'not_member') return { kind: 'organization_refused' };
    if (access === 'sso_required') return { kind: 'sso_required' };
  }

  return { kind: 'admitted' };
}
