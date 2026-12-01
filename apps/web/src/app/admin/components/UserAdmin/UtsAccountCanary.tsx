'use client';

import { useMutation } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { useTRPC } from '@/lib/trpc/utils';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';

export function UtsAccountCanary({ userId }: { userId: string }) {
  const { isSuperadmin } = useAdminPermissions();
  const trpc = useTRPC();
  const check = useMutation(trpc.admin.utsAccount.checkAccount.mutationOptions({ retry: false }));
  const accountImport = useMutation(
    trpc.admin.utsAccount.importAccount.mutationOptions({ retry: false })
  );
  if (!isSuperadmin) return null;
  const busy = check.isPending || accountImport.isPending;

  return (
    <section className="space-y-2 rounded-md border p-4" aria-label="UTS account canary">
      <h2 className="font-semibold">UTS account canary</h2>
      <p>
        Import only after the rollout operator approves this account. No other accounts are
        included.
      </p>
      <div className="flex gap-2">
        <Button variant="outline" disabled={busy} onClick={() => check.mutate({ userId })}>
          Check account
        </Button>
        <Button
          disabled={busy}
          onClick={() => {
            if (window.confirm('Import this Web account and its sign-in methods into UTS?')) {
              check.reset();
              accountImport.mutate({ userId });
            }
          }}
        >
          Import this account
        </Button>
      </div>
      <div role="status">
        {accountImport.data?.outcome === 'imported' && 'UTS accepted the import.'}
        {accountImport.data?.outcome === 'already_imported' && 'This account was already imported.'}
        {accountImport.error?.message}
        {check.data &&
          (check.data.exists
            ? 'UTS has an account with this exact ID.'
            : 'UTS replica did not find this account.')}
        {check.error?.message}
      </div>
    </section>
  );
}
