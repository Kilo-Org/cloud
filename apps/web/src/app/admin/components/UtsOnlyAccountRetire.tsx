'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useTRPC } from '@/lib/trpc/utils';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';

const OUTCOME_TEXT = {
  applied: 'UTS deleted the account and wrote its tombstone:',
  already_applied: 'This account was already deleted:',
  no_subject: 'UTS has no account with this ID and recorded a tombstone:',
} as const;

export function UtsOnlyAccountRetire() {
  const { isSuperadmin } = useAdminPermissions();
  const trpc = useTRPC();
  const [userId, setUserId] = useState('');
  const retire = useMutation(
    trpc.admin.utsAccount.retireUtsOnlyAccount.mutationOptions({ retry: false })
  );
  if (!isSuperadmin) return null;

  return (
    <section className="space-y-2 rounded-md border p-4" aria-label="Retire a UTS-only account">
      <h2 className="font-semibold">Retire a UTS-only account</h2>
      <p>
        Deletes one account that a UTS sign-in created (an ID starting with uts_). It ends its
        sessions and grants and removes its sign-in methods. This cannot be undone.
      </p>
      <div className="flex gap-2">
        <Input
          aria-label="UTS account ID"
          placeholder="uts_..."
          value={userId}
          onChange={event => {
            retire.reset();
            setUserId(event.target.value.trim());
          }}
        />
        <Button
          variant="destructive"
          disabled={retire.isPending || userId.length === 0}
          onClick={() => {
            if (window.confirm(`Delete the UTS account ${userId}? This cannot be undone.`)) {
              retire.mutate({ userId });
            }
          }}
        >
          Retire account
        </Button>
      </div>
      <div role="status">
        {retire.isSuccess && `${OUTCOME_TEXT[retire.data.outcome]} ${retire.variables.userId}`}
        {retire.error?.message}
      </div>
    </section>
  );
}
