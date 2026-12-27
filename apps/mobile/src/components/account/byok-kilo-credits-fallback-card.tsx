import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { StateAction } from '@/components/empty-state';
import { Card } from '@/components/ui/card';
import { RotateCcw } from '@/components/ui/icons';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  assertCurrentMutationEpoch,
  isCurrentMutationEpoch,
  settleCurrentMutation,
} from '@/lib/hooks/mutation-auth-fence';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { isRetryableTrpcError } from '@/lib/trpc-error';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

type KiloCreditsFallback = inferRouterOutputs<MobileRouter>['byok']['getKiloCreditsFallback'];

// Keep the epoch beside the original variables, never in the mutation input.
// Weak keys survive a hook render without retaining completed operations.
const operationEpochs = new WeakMap<object, number>();

const noop = () => undefined;

const generationKeyFor = (organizationId: string | undefined) =>
  `byok.kiloCreditsFallback:${organizationId ?? 'personal'}`;

type ByokKiloCreditsFallbackCardViewProps = Readonly<{
  /** `undefined` while the setting loads. */
  enabled: boolean | undefined;
  /** Owners and admins change the setting; every other member reads it. */
  canEdit: boolean;
  isPending?: boolean;
  /** The setting could not be loaded. */
  loadFailed?: boolean;
  isRetrying?: boolean;
  onChange?: (enabled: boolean) => void;
  onRetry?: () => void;
}>;

export function ByokKiloCreditsFallbackCardView({
  enabled,
  canEdit,
  isPending = false,
  loadFailed = false,
  isRetrying = false,
  onChange,
  onRetry,
}: ByokKiloCreditsFallbackCardViewProps) {
  const { t } = useTranslation();
  const title = t('profile.providerKeys.kiloCreditsFallback.title');
  let trailing: ReactNode = null;
  if (enabled !== undefined) {
    trailing = renderRowTrailing({
      kind: 'switch',
      value: enabled,
      disabled: !canEdit || isPending,
      onValueChange: onChange ?? noop,
      accessibilityLabel: title,
    });
  } else if (!loadFailed) {
    // `bg-muted-soft` because the default `bg-skeleton-fill` equals the card's
    // `bg-secondary` in the light palette, where the placeholder would paint nothing.
    trailing = <Skeleton className="h-6 w-12 rounded-full bg-muted-soft" />;
  }
  let body: ReactNode = null;
  if (enabled !== undefined) {
    body = (
      <View className="gap-2">
        <Text variant="muted">
          {t(
            enabled
              ? 'profile.providerKeys.kiloCreditsFallback.descriptionEnabled'
              : 'profile.providerKeys.kiloCreditsFallback.descriptionDisabled'
          )}
        </Text>
        <Text variant="muted">{t('profile.providerKeys.kiloCreditsFallback.scopeNote')}</Text>
        {!canEdit ? (
          <Text variant="muted">{t('profile.providerKeys.kiloCreditsFallback.readOnly')}</Text>
        ) : null}
      </View>
    );
  } else if (loadFailed) {
    body = (
      <View className="gap-3">
        <Text className="text-destructive">
          {t('profile.providerKeys.kiloCreditsFallback.loadFailed')}
        </Text>
        {onRetry ? (
          <StateAction
            label={t('common.retry')}
            icon={RotateCcw}
            onPress={onRetry}
            loading={isRetrying}
            emphasis="quiet"
          />
        ) : null}
      </View>
    );
  } else {
    body = (
      <View className="gap-2">
        <Skeleton className="h-4 w-full self-start rounded-md bg-muted-soft" />
        <Skeleton className="h-4 w-full self-start rounded-md bg-muted-soft" />
        <Skeleton className="h-4 w-2/3 self-start rounded-md bg-muted-soft" />
      </View>
    );
  }
  return (
    <Card>
      <View className="flex-row items-center justify-between gap-3">
        <Text
          variant="heading"
          className={cn('min-w-0 flex-1', !canEdit && 'text-muted-foreground')}
        >
          {title}
        </Text>
        {trailing}
      </View>
      {body}
    </Card>
  );
}

/**
 * The organization's fall-back-to-Kilo-credits setting. `canEdit` only closes
 * the control: the server limits an organization's setting to its owners and
 * admins. The toggle is optimistic and rolls back only while its generation
 * still owns the cache key and its auth epoch matches the active account.
 */
export function ByokKiloCreditsFallbackCard({
  organizationId,
  canEdit = true,
}: Readonly<{ organizationId: string; canEdit?: boolean }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const query = useQuery(trpc.byok.getKiloCreditsFallback.queryOptions({ organizationId }));
  const queryKeyFor = (id: string | undefined) =>
    trpc.byok.getKiloCreditsFallback.queryKey({ organizationId: id });
  const fallbackOptions = trpc.byok.setKiloCreditsFallback.mutationOptions({
    onMutate: async input => {
      const authEpoch = operationEpochs.get(input) ?? currentAuthEpoch();
      operationEpochs.set(input, authEpoch);
      if (!isCurrentMutationEpoch(authEpoch)) {
        return undefined;
      }
      const queryKey = queryKeyFor(input.organizationId);
      await queryClient.cancelQueries({ queryKey });
      if (!isCurrentMutationEpoch(authEpoch)) {
        return undefined;
      }
      const generationKey = generationKeyFor(input.organizationId);
      const generation = nextMutationGeneration(generationKey);
      const previous = queryClient.getQueryData<KiloCreditsFallback>(queryKey);
      queryClient.setQueryData<KiloCreditsFallback>(queryKey, { enabled: input.enabled });
      return { previous, generation, generationKey, authEpoch };
    },
    onError: (error, input, context) => {
      const authEpoch = context?.authEpoch ?? operationEpochs.get(input);
      if (!isCurrentMutationEpoch(authEpoch)) {
        return;
      }
      if (context && isLatestMutationGeneration(context.generationKey, context.generation)) {
        queryClient.setQueryData(queryKeyFor(input.organizationId), context.previous);
      }
      toast.error(
        knownServerErrorMessage(error) ?? t('profile.providerKeys.kiloCreditsFallback.updateFailed')
      );
    },
    // eslint-disable-next-line max-params -- React Query's onSettled callback signature is (data, error, variables, context)
    onSettled: (_result, _error, input, context) => {
      if (context && isCurrentMutationEpoch(context.authEpoch)) {
        void queryClient.invalidateQueries({ queryKey: queryKeyFor(input.organizationId) });
      }
    },
  });
  const update = useMutation({
    ...fallbackOptions,
    mutationFn: (input, context) => {
      const epoch = operationEpochs.get(input);
      assertCurrentMutationEpoch(epoch);
      if (!fallbackOptions.mutationFn) {
        throw new Error('No mutationFn found');
      }
      return settleCurrentMutation(epoch, fallbackOptions.mutationFn(input, context));
    },
  });
  const pendingEnabled = update.isPending ? update.variables.enabled : undefined;
  return (
    <ByokKiloCreditsFallbackCardView
      enabled={pendingEnabled ?? query.data?.enabled}
      canEdit={canEdit}
      isPending={update.isPending}
      loadFailed={query.isError}
      isRetrying={query.isFetching}
      onRetry={
        query.isError && isRetryableTrpcError(query.error)
          ? () => {
              void query.refetch();
            }
          : undefined
      }
      onChange={enabled => {
        const input = { organizationId, enabled };
        operationEpochs.set(input, currentAuthEpoch());
        update.mutate(input);
      }}
    />
  );
}
