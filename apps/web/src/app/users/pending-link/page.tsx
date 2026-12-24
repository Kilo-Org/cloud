import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { PendingLinkForm, type PendingLinkInitialView } from '@/components/auth/PendingLinkForm';
import { loadPendingLinkClientSummary } from '@/lib/auth/pending-link-summary';
import React from 'react';

export const dynamic = 'force-dynamic';

export default async function PendingLinkPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>;
}) {
  const params = await searchParams;
  let initialView: PendingLinkInitialView;
  try {
    const summary = await loadPendingLinkClientSummary();
    initialView = summary ? { kind: 'ready', summary } : { kind: 'expired' };
  } catch {
    initialView = { kind: 'load-error' };
  }
  return (
    <AuthPageLayout>
      <div className="mt-4 flex flex-col items-center">
        <PendingLinkForm
          initialError={params['error']}
          confirm={params['confirm'] === '1'}
          initialView={initialView}
        />
      </div>
    </AuthPageLayout>
  );
}
