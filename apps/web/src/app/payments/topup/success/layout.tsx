import React from 'react';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';

export default async function TopUpSuccessLayout({ children }: { children: React.ReactNode }) {
  await getServerComponentUserOrRedirect();
  return <>{children}</>;
}
