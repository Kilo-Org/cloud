'use client';

import { useId } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { byokCardContentClass, byokCardHeaderClass } from './ByokConnections';

export const KILO_CREDITS_FALLBACK_TITLE = 'Fall back to Kilo credits';
export const KILO_CREDITS_FALLBACK_READ_ONLY_NOTE =
  'Only organization owners and admins can change this setting.';

const UNSERVABLE_REQUESTS = {
  personal: 'your BYOK keys, ChatGPT connection or Claude link',
  organization: "the organization's BYOK keys, members' ChatGPT connections or Claude link",
} as const;

const CREDITS_OWNER = { personal: 'your', organization: "the organization's" } as const;

export function kiloCreditsFallbackDescription(enabled: boolean, isOrganization: boolean) {
  const scope = isOrganization ? 'organization' : 'personal';
  return enabled
    ? `Requests that ${UNSERVABLE_REQUESTS[scope]} cannot serve (disconnected, rate limited, out of quota, or failing) continue on Kilo's own providers and are charged to ${CREDITS_OWNER[scope]} Kilo credits.`
    : `Requests that ${UNSERVABLE_REQUESTS[scope]} cannot serve (disconnected, rate limited, out of quota, or failing) fail with an error instead. ${isOrganization ? "The organization's" : 'Your'} Kilo credits are never used for them.`;
}

export const KILO_CREDITS_FALLBACK_SCOPE_NOTE =
  'Requests for models with no BYOK route, or whose keys and connections are all turned off, always use Kilo credits. Auto models always fall back to Kilo credits.';

export type ByokKiloCreditsFallbackCardViewProps = {
  /** `undefined` while the setting loads. */
  enabled: boolean | undefined;
  /** Whether the viewer may change the setting; members of an organization may only read it. */
  canEdit: boolean;
  isOrganization: boolean;
  isPending?: boolean;
  /** The setting could not be loaded. */
  loadFailed?: boolean;
  onChange?: (enabled: boolean) => void;
};

export function ByokKiloCreditsFallbackCardView({
  enabled,
  canEdit,
  isOrganization,
  isPending = false,
  loadFailed = false,
  onChange,
}: ByokKiloCreditsFallbackCardViewProps) {
  const titleId = useId();
  const descriptionId = useId();
  return (
    <Card>
      <CardHeader className={byokCardHeaderClass}>
        <CardTitle id={titleId}>{KILO_CREDITS_FALLBACK_TITLE}</CardTitle>
        {enabled === undefined ? (
          loadFailed ? null : (
            <Skeleton className="h-6 w-11 rounded-full" />
          )
        ) : (
          <Switch
            checked={enabled}
            onCheckedChange={checked => onChange?.(checked)}
            disabled={!canEdit || isPending}
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
          />
        )}
      </CardHeader>
      <CardContent className={cn(byokCardContentClass, 'flex flex-col gap-2')} id={descriptionId}>
        {enabled === undefined ? (
          loadFailed ? (
            <p className="type-body text-status-destructive">
              This setting could not be loaded. Reload the page to try again.
            </p>
          ) : (
            <Skeleton className="h-10 w-full" />
          )
        ) : (
          <>
            <p className="type-body text-muted-foreground">
              {kiloCreditsFallbackDescription(enabled, isOrganization)}
            </p>
            <p className="type-body text-muted-foreground">{KILO_CREDITS_FALLBACK_SCOPE_NOTE}</p>
            {!canEdit ? (
              <p className="type-body text-muted-foreground">
                {KILO_CREDITS_FALLBACK_READ_ONLY_NOTE}
              </p>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The fall-back-to-Kilo-credits setting of the personal account, or of the organization when
 * `organizationId` is set. `canEdit` only hides the control: the server limits an organization's
 * setting to its owners and admins.
 */
export function ByokKiloCreditsFallbackCard({
  organizationId,
  canEdit = true,
}: {
  organizationId?: string;
  canEdit?: boolean;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const input = { organizationId };
  const query = useQuery(trpc.byok.getKiloCreditsFallback.queryOptions(input));
  const mutation = useMutation(
    trpc.byok.setKiloCreditsFallback.mutationOptions({
      onSuccess: () =>
        Promise.all([
          queryClient.invalidateQueries(trpc.byok.getKiloCreditsFallback.pathFilter()),
          queryClient.invalidateQueries(trpc.byok.previewRouting.pathFilter()),
        ]),
      onError: error => {
        toast.error(`Failed to update the setting: ${error.message}`);
      },
    })
  );
  return (
    <ByokKiloCreditsFallbackCardView
      enabled={mutation.isPending ? mutation.variables.enabled : query.data?.enabled}
      canEdit={canEdit}
      isOrganization={organizationId !== undefined}
      isPending={mutation.isPending}
      loadFailed={query.isError}
      onChange={enabled => mutation.mutate({ ...input, enabled })}
    />
  );
}
