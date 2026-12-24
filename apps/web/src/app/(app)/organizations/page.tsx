import * as Sentry from '@sentry/nextjs';
import type { UserOrganizationWithSeats } from '@kilocode/web-shared/lib/organizations/organization-types';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { getRequestUserOrganizationsWithSeats } from '@/lib/organizations/server-component-organizations';
import { NoOrganizationsState } from '@/components/organizations/NoOrganizationsState';
import { OrganizationsErrorState } from '@/components/organizations/OrganizationsErrorState';
import { OrganizationsList } from '@/components/organizations/OrganizationsList';
import { OrganizationsPageHeader } from '@/components/organizations/OrganizationsPageHeader';
import { NewOrganizationButton } from '@/components/organizations/new/NewOrganizationButton';
import { PageLayout } from '@/components/PageLayout';

const RETRYABLE_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '40001',
  '40P01',
  '53000',
  '53100',
  '53200',
  '53300',
  '57014',
  '57P01',
  '57P02',
  '57P03',
]);

function isRetryableOrganizationsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const { code, message, cause } = error as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (typeof code === 'string' && RETRYABLE_ERROR_CODES.has(code)) {
    return true;
  }
  if (
    typeof message === 'string' &&
    /connection|timeout|timed out|temporarily unavailable|too many clients/i.test(message)
  ) {
    return true;
  }
  if (cause && cause !== error) {
    return isRetryableOrganizationsError(cause);
  }
  return false;
}

export default async function OrganizationsPage() {
  const { user } = await getServerComponentUserOrRedirect('/users/sign_in');

  let orgs: UserOrganizationWithSeats[];
  try {
    orgs = await getRequestUserOrganizationsWithSeats(user.id);
  } catch (error) {
    Sentry.captureException(error, {
      tags: { section: 'organizations' },
      extra: { userId: user.id },
    });
    return <OrganizationsErrorState retryable={isRetryableOrganizationsError(error)} />;
  }

  const hasAnyOrganizations = orgs.length > 0;

  return (
    <PageLayout title="Organizations">
      <div className="mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-6">
        <OrganizationsPageHeader action={<NewOrganizationButton />} />
        {!hasAnyOrganizations ? <NoOrganizationsState /> : <OrganizationsList orgs={orgs} />}
      </div>
    </PageLayout>
  );
}
