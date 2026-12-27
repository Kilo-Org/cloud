import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useColorScheme, View } from 'react-native';
import { toast } from 'sonner-native';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { organizationErrorMessage } from '@/lib/server-error-copy';
import { useTRPC } from '@/lib/trpc';

type KiloCreditsFallback = Readonly<{ enabled: boolean }>;

type ByokKiloCreditsFallbackCardViewProps = Readonly<{
  /** `undefined` while the setting loads or after a failed first read. */
  enabled: boolean | undefined;
  /** Whether the viewer may change the setting; other members may only read it. */
  canEdit: boolean;
  isPending?: boolean;
  /** The setting could not be loaded. */
  loadFailed?: boolean;
  onRetry?: () => void;
  onChange?: (enabled: boolean) => void;
}>;

export function ByokKiloCreditsFallbackCardView({
  enabled,
  canEdit,
  isPending = false,
  loadFailed = false,
  onRetry,
  onChange,
}: ByokKiloCreditsFallbackCardViewProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const isDark = useColorScheme() === 'dark';
  const title = t('profile.providerKeys.kiloCreditsFallback.title');
  const disabled = !canEdit || isPending;
  // The shared disabled pair is a translucent ink track with a soft grip,
  // which blends into this card's `bg-secondary` in light mode. Read-only
  // viewers instead get the muted ink track under the white grip so the
  // control still reads as an on switch at a glance.
  const readOnlySwitchColors =
    !canEdit && !isDark
      ? {
          thumbColor: colors.primaryForeground,
          trackColor: { false: colors.mutedForeground, true: colors.mutedForeground },
        }
      : undefined;
  let trailing: ReactNode = null;
  if (enabled === undefined) {
    trailing = loadFailed ? null : <Skeleton className="h-6 w-11 rounded-full bg-muted-soft" />;
  } else {
    trailing = renderRowTrailing({
      kind: 'switch',
      value: enabled,
      disabled,
      accessibilityLabel: title,
      accessibilityState: { checked: enabled, disabled, busy: isPending },
      ...readOnlySwitchColors,
      onValueChange: next => {
        if (disabled) {
          return;
        }
        onChange?.(next);
      },
    });
  }
  let body: ReactNode = null;
  if (enabled === undefined && loadFailed) {
    body = (
      <View className="gap-2">
        <Text variant="muted">{t('profile.providerKeys.kiloCreditsFallback.loadFailed')}</Text>
        {onRetry ? (
          <Button variant="outline" size="sm" onPress={onRetry}>
            <Text>{t('common.retry')}</Text>
          </Button>
        ) : null}
      </View>
    );
  } else if (enabled === undefined) {
    body = (
      <>
        <Skeleton className="h-4 w-full rounded-md bg-muted-soft" />
        <Skeleton className="h-4 w-3/4 rounded-md bg-muted-soft" />
        <Skeleton className="h-4 w-full rounded-md bg-muted-soft" />
      </>
    );
  } else {
    body = (
      <>
        {enabled ? (
          <Text variant="muted">
            {t('profile.providerKeys.kiloCreditsFallback.descriptionEnabled')}
          </Text>
        ) : (
          <Text variant="muted">
            {t('profile.providerKeys.kiloCreditsFallback.descriptionDisabled')}
          </Text>
        )}
        <Text variant="muted">{t('profile.providerKeys.kiloCreditsFallback.scopeNote')}</Text>
        {!canEdit ? (
          <Text variant="muted">{t('profile.providerKeys.kiloCreditsFallback.readOnly')}</Text>
        ) : null}
      </>
    );
  }
  return (
    <Card>
      <View className="flex-row items-center justify-between gap-3">
        <Text className="min-w-0 flex-1 text-sm font-medium">{title}</Text>
        {trailing}
      </View>
      {body}
    </Card>
  );
}

/**
 * The organization fall-back-to-Kilo-credits setting. `canEdit` only hides the
 * control: the server limits an organization's setting to its owners and admins.
 */
export function ByokKiloCreditsFallbackCard({
  organizationId,
  canEdit,
}: Readonly<{ organizationId: string; canEdit: boolean }>) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const input = { organizationId };
  const queryKey = trpc.byok.getKiloCreditsFallback.queryKey(input);
  const query = useQuery(trpc.byok.getKiloCreditsFallback.queryOptions(input));
  const generationKey = `byok.kiloCreditsFallback:${organizationId}`;
  const mutation = useMutation(
    trpc.byok.setKiloCreditsFallback.mutationOptions({
      onMutate: async variables => {
        await queryClient.cancelQueries({ queryKey });
        const generation = nextMutationGeneration(generationKey);
        const previous = queryClient.getQueryData<KiloCreditsFallback>(queryKey);
        queryClient.setQueryData<KiloCreditsFallback>(queryKey, { enabled: variables.enabled });
        return { previous, generation };
      },
      onError: (error, _variables, context) => {
        if (context && isLatestMutationGeneration(generationKey, context.generation)) {
          queryClient.setQueryData<KiloCreditsFallback>(queryKey, context.previous);
        }
        toast.error(organizationErrorMessage(error, false, 'absent'));
      },
      onSettled: () => {
        void queryClient.invalidateQueries({ queryKey });
      },
    })
  );

  return (
    <ByokKiloCreditsFallbackCardView
      enabled={query.data?.enabled}
      canEdit={canEdit}
      isPending={mutation.isPending}
      loadFailed={query.isError}
      onRetry={() => {
        void query.refetch();
      }}
      onChange={enabled => {
        if (!canEdit || mutation.isPending) {
          return;
        }
        mutation.mutate({ organizationId, enabled });
      }}
    />
  );
}
