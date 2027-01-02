import { sql } from 'drizzle-orm';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import { describeDbFailure } from '../util/db-failure';

export type LegacyOrganizationSsoOutcome = 'admitted' | 'sso_required' | 'unavailable';

export type LegacyOrganizationSsoContext = {
  legacyInteractive?: boolean;
  legacyOrganizationId?: string;
  legacySsoOrganizationId?: string;
  interactiveGrant?: boolean;
  ssoAuthenticated?: boolean;
  grantSsoOrganizationId?: string;
};

/**
 * Enforces the live organization SSO policy for an interactive legacy Kilo credential on a
 * session whose organization was resolved after the gate. A personal session, a non-interactive
 * credential and an unbound credential on a personal session pass without a lookup. A failed
 * policy read is a retryable refusal, never open, and is logged with redacted database fields.
 */
export async function checkLegacyOrganizationSso(
  params: LegacyOrganizationSsoContext & {
    connectionString?: string;
    db?: Pick<WorkerDb, 'select' | 'execute'>;
    kiloUserId: string;
    organizationId: string | null | undefined;
  }
): Promise<LegacyOrganizationSsoOutcome> {
  const interactiveGrant = params.interactiveGrant === true;
  if (
    (params.legacyInteractive !== true && !interactiveGrant) ||
    params.organizationId === null ||
    params.organizationId === undefined
  ) {
    return 'admitted';
  }
  if (params.db === undefined && params.connectionString === undefined) {
    console.error({ event: 'legacy_organization_sso_check_failed', errorClass: 'MissingBinding' });
    return 'unavailable';
  }
  const amr = interactiveGrant
    ? params.ssoAuthenticated === true
      ? ['sso']
      : undefined
    : params.legacySsoOrganizationId !== undefined
      ? ['sso']
      : undefined;
  const ssoOrganizationId = interactiveGrant
    ? params.ssoAuthenticated === true
      ? params.grantSsoOrganizationId
      : undefined
    : params.legacySsoOrganizationId;
  try {
    const db =
      params.db ?? getWorkerDb(params.connectionString as string, { statement_timeout: 2_000 });
    // The shared transaction connection has no statement_timeout of its own, so bound the
    // policy reads locally and restore the session setting before the rest of the transaction.
    if (params.db !== undefined) {
      await params.db.execute(sql`SET LOCAL statement_timeout = '2s'`);
    }
    try {
      const admitted = await admitsInteractiveOrganizationCredential(db, {
        organizationId: params.organizationId,
        amr,
        ...(!interactiveGrant &&
          params.legacyOrganizationId !== undefined && {
            tokenOrganizationId: params.legacyOrganizationId,
          }),
        ...(ssoOrganizationId !== undefined && { ssoOrganizationId }),
      });
      return admitted ? 'admitted' : 'sso_required';
    } finally {
      if (params.db !== undefined) {
        await params.db.execute(sql`RESET statement_timeout`).catch(() => undefined);
      }
    }
  } catch (error) {
    console.error({
      event: 'legacy_organization_sso_check_failed',
      ...describeDbFailure(error),
    });
    return 'unavailable';
  }
}
