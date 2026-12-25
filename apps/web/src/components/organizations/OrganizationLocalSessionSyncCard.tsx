'use client';

import { useId } from 'react';
import { CloudUpload } from 'lucide-react';
import { useUpdateOrganizationLocalSessionSync } from '@/app/api/organizations/hooks';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useOrganizationReadOnly } from '@/lib/organizations/use-organization-read-only';
import { resolveOrganizationLocalSessionSyncPolicy } from '@kilocode/app-shared/organizations';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';

export type LocalSessionSyncCardValues = {
  enabled: boolean;
  unreadable: boolean;
};

/**
 * Resolves the stored setting for display. An unrecognized value fails closed in
 * session-sync with a retryable 503 rather than a clean 403 deny, so flag it
 * explicitly instead of rendering a normal Off switch.
 */
export function localSessionSyncCardValues(value: unknown): LocalSessionSyncCardValues {
  const policy = resolveOrganizationLocalSessionSyncPolicy(value);
  if (policy === null) {
    return { enabled: false, unreadable: true };
  }
  return { enabled: policy === 'allow', unreadable: false };
}

export function unreadableLocalSessionSyncMessage(params: {
  readonly: boolean;
  isTrialReadOnly: boolean;
}): string {
  if (params.readonly) {
    return 'Local session uploads for this organization are failing with a retryable error until an organization owner or admin saves a valid setting.';
  }
  if (params.isTrialReadOnly) {
    return 'Local session uploads for this organization are failing with a retryable error until a valid setting is saved. An active trial or subscription is required to repair it.';
  }
  return 'Local session uploads for this organization are failing with a retryable error until a valid setting is saved. Choose a policy below to repair it.';
}

type Props = {
  organizationId: string;
  localSessionSync: OrganizationSettings['localSessionSync'];
  readonly: boolean;
};

export function OrganizationLocalSessionSyncCard({
  organizationId,
  localSessionSync,
  readonly,
}: Props) {
  const id = useId();
  const update = useUpdateOrganizationLocalSessionSync();
  const isTrialReadOnly = useOrganizationReadOnly(organizationId);
  const { enabled, unreadable } = localSessionSyncCardValues(localSessionSync);
  const canRepair = !readonly && !isTrialReadOnly;
  const controlsDisabled = !canRepair || update.isPending;
  const describedBy = update.error
    ? `${id}-help ${id}-status ${id}-error`
    : `${id}-help ${id}-status`;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <CloudUpload className="size-5 shrink-0" aria-hidden />
          Local session sync
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {unreadable ? (
          <Alert variant="destructive">
            <AlertTitle>Stored local session sync setting is invalid</AlertTitle>
            <AlertDescription className="space-y-3">
              <p>{unreadableLocalSessionSyncMessage({ readonly, isTrialReadOnly })}</p>
              {canRepair ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={update.isPending}
                    onClick={() => update.mutate({ organizationId, localSessionSync: 'deny' })}
                  >
                    Keep local sync off
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={update.isPending}
                    onClick={() => update.mutate({ organizationId, localSessionSync: 'allow' })}
                  >
                    Allow local sync
                  </Button>
                </div>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}
        <div className="flex min-h-11 items-center justify-between gap-4">
          <Label htmlFor={id} className="min-h-11 leading-snug">
            Allow members to sync local v2 sessions to Kilo Cloud
          </Label>
          <Switch
            id={id}
            aria-describedby={describedBy}
            aria-invalid={Boolean(update.error)}
            checked={enabled}
            disabled={controlsDisabled || unreadable}
            onCheckedChange={checked =>
              update.mutate({ organizationId, localSessionSync: checked ? 'allow' : 'deny' })
            }
          />
        </div>
        <p id={`${id}-help`} className="text-muted-foreground text-sm">
          When off, new local v2 sessions and updates from members’ devices won’t sync to Kilo Cloud
          for this organization. Previously synced sessions are kept. During the initial rollout,
          uploads can continue until the sync service update is live. After that, changes take up to
          5 minutes to apply for active clients. Hosted Cloud Agent sessions are not affected, and
          child organizations manage this setting separately.
        </p>
        <p id={`${id}-status`} role="status" className="text-muted-foreground text-sm empty:hidden">
          {readonly
            ? 'Only organization owners and admins can change local session sync.'
            : update.isPending
              ? 'Saving…'
              : update.isSuccess
                ? 'Setting saved.'
                : null}
        </p>
        {update.error && (
          <p id={`${id}-error`} role="alert" className="text-destructive text-sm">
            Local session sync was not saved. {update.error.message}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
