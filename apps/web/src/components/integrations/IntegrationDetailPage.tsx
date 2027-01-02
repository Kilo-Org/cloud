import 'server-only';

import { Suspense } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { PageLayout } from '@/components/PageLayout';
import { SetPageTitle } from '@/components/SetPageTitle';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';
import {
  getIntegrationDetailConfig,
  isIntegrationDetailPlatform,
  type IntegrationDetailPlatform,
} from '@/lib/integrations/integration-detail-config';
import { renderIntegrationDetail } from './integration-detail-registry';
import type { IntegrationDetailSearchParams } from './integration-detail-registry';

export type { IntegrationDetailSearchParams };
export { PrefetchedBitbucketIntegrationDetails } from './PrefetchedBitbucketIntegrationDetails';

type DetailRenderProps = {
  organizationId?: string;
  role?: OrganizationRole;
  search: Awaited<IntegrationDetailSearchParams>;
};

function getIntegrationDetailPlatform(platform: string): IntegrationDetailPlatform {
  if (!isIntegrationDetailPlatform(platform)) {
    notFound();
  }

  return platform;
}

function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Button asChild variant="ghost" size="sm" className="gap-2">
      <Link href={href}>
        <ArrowLeft className="size-4" />
        {label}
      </Link>
    </Button>
  );
}

function IntegrationDetailsFallback() {
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="animate-pulse space-y-4">
          <div className="bg-muted h-20 rounded" />
          <div className="bg-muted h-32 rounded" />
        </div>
      </CardContent>
    </Card>
  );
}

async function PlatformIntegrationDetails({
  platform,
  organizationId,
  role,
  search,
}: DetailRenderProps & { platform: IntegrationDetailPlatform }) {
  return renderIntegrationDetail({
    surface: 'web',
    platform,
    organizationId,
    role,
    search,
  });
}

function SuspendedIntegrationDetails(
  props: DetailRenderProps & { platform: IntegrationDetailPlatform }
) {
  return (
    <Suspense fallback={<IntegrationDetailsFallback />}>
      <PlatformIntegrationDetails {...props} />
    </Suspense>
  );
}

export async function UserIntegrationDetailPage({
  platform,
  searchParams,
}: {
  platform: string;
  searchParams: IntegrationDetailSearchParams;
}) {
  const detailPlatform = getIntegrationDetailPlatform(platform);
  if (detailPlatform === PLATFORM.BITBUCKET) notFound();
  const entry = getIntegrationDetailConfig(detailPlatform);
  await getServerComponentUserOrRedirect('/users/sign_in');
  const search = await searchParams;
  const returnTo = search.returnTo ? validateReturnPath(search.returnTo) : null;

  return (
    <PageLayout
      title={entry.title}
      subtitle={entry.userSubtitle}
      headerActions={
        <BackLink
          href={returnTo ?? '/integrations'}
          label={returnTo ? 'Return to setup' : 'Back to Integrations'}
        />
      }
    >
      <SuspendedIntegrationDetails
        platform={detailPlatform}
        search={{ ...search, returnTo: returnTo ?? undefined }}
      />
    </PageLayout>
  );
}

export async function OrganizationIntegrationDetailPage({
  params,
  platform,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  platform: string;
  searchParams: IntegrationDetailSearchParams;
}) {
  const detailPlatform = getIntegrationDetailPlatform(platform);
  const entry = getIntegrationDetailConfig(detailPlatform);
  const search = await searchParams;
  const returnTo = search.returnTo ? validateReturnPath(search.returnTo) : null;

  return (
    <OrganizationByPageLayout
      params={params}
      render={({ role, organization }) => (
        <>
          <div className="space-y-4">
            <BackLink
              href={returnTo ?? `/organizations/${organization.id}/integrations`}
              label={returnTo ? 'Return to setup' : 'Back to Integrations'}
            />
            <SetPageTitle title={entry.title} />
            <p className="text-muted-foreground">{entry.organizationSubtitle(organization.name)}</p>
          </div>

          <SuspendedIntegrationDetails
            platform={detailPlatform}
            organizationId={organization.id}
            role={role}
            search={{ ...search, returnTo: returnTo ?? undefined }}
          />
        </>
      )}
    />
  );
}
