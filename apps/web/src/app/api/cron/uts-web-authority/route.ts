import { NextResponse } from 'next/server';
import { OrganizationDomainState } from '@workos-inc/node';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { webAuthorityEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { getWorkOsClient } from '@/lib/workos';

async function lookupSso(appOrganizationId: string) {
  const workos = await getWorkOsClient();
  const organization = await workos.organizations
    .getOrganizationByExternalId(appOrganizationId)
    .catch((error: unknown) => {
      if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404)
        return null;
      throw error;
    });
  if (!organization) return null;
  if (organization.externalId !== appOrganizationId)
    throw new Error('WorkOS organization mapping changed');
  const connections = await workos.sso.listConnections({
    organizationId: organization.id,
    limit: 100,
  });
  if (connections.listMetadata.after) throw new Error('Too many WorkOS connections to synchronize');
  return {
    id: organization.id,
    connectionIds: connections.data
      .filter(item => item.state === 'active' && item.organizationId === organization.id)
      .map(item => item.id)
      .sort(),
    verifiedDomains: (organization.domains ?? [])
      .filter(item => item.state === OrganizationDomainState.Verified)
      .map(item => item.domain.toLowerCase()),
  };
}

export async function GET(request: Request) {
  if (!webAuthorityEnabled()) return NextResponse.json({ enabled: false });
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const counts = await drainWebAuthority({ lookupSso });
    console.info('[cron/uts-web-authority] completed', counts);
    return NextResponse.json(counts);
  } catch {
    console.error('[cron/uts-web-authority] failed');
    return NextResponse.json({ error: 'Authority dispatch failed' }, { status: 500 });
  }
}
