'use client';

import dynamic from 'next/dynamic';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';

const AdminOmniboxContent = dynamic(
  () => import('./AdminOmniboxContent').then(module => ({ default: module.AdminOmniboxContent })),
  { ssr: false }
);

/**
 * AdminOmnibox Component
 *
 * A hidden admin command palette that can be opened by typing "kilospeed" or "ks".
 * Only available to Kilo admins.
 */
export function AdminOmnibox() {
  const viewer = useBrowserViewer();

  // Only render for authenticated admins
  if (viewer.status !== 'authenticated' || !viewer.isAdmin) {
    return null;
  }

  return <AdminOmniboxContent />;
}
