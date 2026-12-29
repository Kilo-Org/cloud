import React from 'react';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';

export default async function BYOKLayout({ children }: { children: React.ReactNode }) {
  await getServerComponentUserOrRedirect();
  return <>{children}</>;
}
