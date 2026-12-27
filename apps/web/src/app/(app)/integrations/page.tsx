import type { Metadata } from 'next';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { IntegrationsPageClient } from './IntegrationsPageClient';

export const metadata: Metadata = {
  title: 'Integrations | Kilo Code',
};

export default async function UserIntegrationsPage() {
  await getUserFromAuthOrRedirect('/users/sign_in');
  return <IntegrationsPageClient />;
}
