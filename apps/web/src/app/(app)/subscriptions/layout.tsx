import type { ReactNode } from 'react';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';

export default async function SubscriptionsLayout({ children }: { children: ReactNode }) {
  await getServerComponentUserOrRedirect();
  return children;
}
