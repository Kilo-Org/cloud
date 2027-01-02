import Link from 'next/link';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { LANDING_URL } from '@kilocode/web-shared/lib/constants';
import { isCloudDataExportUIEnabled } from '@/lib/user-data-export-ui';
import { PageLayout } from '@/components/PageLayout';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DataExportsClient } from './DataExportsClient';
import { RequestDataDeletionCard } from './RequestDataDeletionCard';

const SUPPORT_URL = `${LANDING_URL}/support`;

const ACCOUNT_DATA_LINKS = [
  { href: '/profile', label: 'Profile' },
  { href: '/connected-accounts', label: 'Connected accounts' },
  { href: '/account/sessions', label: 'Sessions' },
  { href: '/usage', label: 'Usage' },
  { href: '/billing', label: 'Billing' },
] as const;

function DataAccessGuidanceCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Viewing your account data</CardTitle>
        <CardDescription>
          You can review most of the data stored with your Kilo account from these pages:
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col items-start gap-3">
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {ACCOUNT_DATA_LINKS.map(link => (
            <li key={link.href}>
              <Link href={link.href} className="underline underline-offset-4">
                {link.label}
              </Link>
            </li>
          ))}
        </ul>
        <p className="text-muted-foreground text-sm">
          Data exports are handled by our support team. Request an export from the{' '}
          <a
            href={SUPPORT_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-4"
          >
            support form
          </a>
          .
        </p>
      </CardContent>
    </Card>
  );
}

export default async function DataExportsPage() {
  const user = await getUserFromAuthOrRedirect('/users/sign_in?callbackPath=/data-exports');
  const exportUIEnabled = (await isCloudDataExportUIEnabled(user.id)) === true;

  return (
    <PageLayout
      title={exportUIEnabled ? 'Data exports' : 'Account data and exports'}
      subtitle={
        exportUIEnabled
          ? 'Request and download a copy of the data stored with your Kilo account.'
          : 'Review your account data, request an export, or request deletion of your Kilo account and its data.'
      }
    >
      {exportUIEnabled ? <DataExportsClient /> : <DataAccessGuidanceCard />}
      <RequestDataDeletionCard exportUIEnabled={exportUIEnabled} />
    </PageLayout>
  );
}
