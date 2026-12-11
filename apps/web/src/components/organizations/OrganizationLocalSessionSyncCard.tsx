'use client';

import { useId } from 'react';
import { CloudUpload } from 'lucide-react';
import { useUpdateOrganizationLocalSessionSync } from '@/app/api/organizations/hooks';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';

type Props = {
  organizationId: string;
  localSessionSync: OrganizationSettings['localSessionSync'];
  readonly: boolean;
  trialExpired?: boolean;
};

export function OrganizationLocalSessionSyncCard({
  organizationId,
  localSessionSync,
  readonly,
  trialExpired = false,
}: Props) {
  const id = useId();
  const update = useUpdateOrganizationLocalSessionSync();
  const enabled = localSessionSync === undefined || localSessionSync === 'allow';
  const cannotEnable = !enabled && trialExpired;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <CloudUpload className="size-5 shrink-0" aria-hidden />
          Local session sync
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        <div className="flex min-h-11 items-center justify-between gap-4">
          <Label htmlFor={id} className="min-h-11 leading-snug">
            Allow members to sync local v2 sessions to Kilo Cloud
          </Label>
          <Switch
            id={id}
            aria-describedby={`${id}-help ${id}-status`}
            checked={enabled}
            disabled={readonly || cannotEnable || update.isPending}
            onCheckedChange={checked =>
              update.mutate({ organizationId, localSessionSync: checked ? 'allow' : 'deny' })
            }
          />
        </div>
        <p id={`${id}-help`} className="text-muted-foreground text-sm">
          When off, new local v2 sessions and updates from members’ devices won’t sync to Kilo Cloud
          for this organization. Previously synced sessions are kept.
        </p>
        <p id={`${id}-status`} role="status" className="text-muted-foreground text-sm empty:hidden">
          {readonly
            ? 'Only organization owners and admins can change local session sync.'
            : cannotEnable
              ? 'An active trial or subscription is required to turn sync back on.'
              : update.isPending
                ? 'Saving…'
                : update.isSuccess
                  ? 'Saved.'
                  : null}
        </p>
        {update.error && (
          <p role="alert" className="text-destructive text-sm">
            Local session sync was not saved. {update.error.message}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
