import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
import { isRetryableTrpcError, readTrpcErrorField } from '@/lib/trpc-error';
import { useTRPC } from '@/lib/trpc';

type KiloCreditsFallback = { enabled: boolean };

// Keep the epoch beside the original variables, never in the mutation input.
// Weak keys survive a hook render without retaining completed operations.
const operationEpochs = new WeakMap<object, number>();

function FallbackTrailing({
  enabled,
  canEdit,
  isPending,
  loadFailed,
  title,
  onChange,
}: Readonly<{
  enabled: boolean | undefined;
  canEdit: boolean;
  isPending: boolean;
  loadFailed: boolean;
  title: string;
  onChange?: (enabled: boolean) => void;
}>) {
  const { t } = useTranslation();
  if (enabled === undefined) {
    return loadFailed ? null : <Skeleton className="h-6 w-12 rounded-full bg-muted-soft" />;
  }
  const disabled = !canEdit || isPending;
  return renderRowTrailing({
    kind: 'switch',
    value: enabled,
    disabled,
    accessibilityLabel: title,
    accessibilityHint: canEdit ? undefined : t('profile.providerKeys.kiloCreditsFallback.readOnly'),
    accessibilityState: {
      checked: enabled,
      disabled,
      busy: isPending,
    },
    onValueChange: next => {
      onChange?.(next);
    },
  });
}

function FallbackBody({
  enabled,
  canEdit,
  loadFailed,
  isRetrying,
  onRetry,
}: Readonly<{
  enabled: boolean | undefined;
  canEdit: boolean;
  loadFailed: boolean;
  isRetrying: boolean;
  onRetry?: () => void;
}>) {
  const { t } = useTranslation();
  if (enabled === undefined) {
    if (!loadFailed) {
      return <Skeleton className="h-10 w-full bg-muted-soft" />;
    }
    return (
      <View className="gap-2">
        <Text variant="muted">{t('profile.providerKeys.kiloCreditsFallback.loadFailed')}</Text>
        {onRetry ? (
          <StateAction
            label={t('common.retry')}
            icon={RotateCcw}
            loading={isRetrying}
            emphasis="quiet"
            onPress={onRetry}
            accessibilityLabel={t('common.retry')}
          />
        ) : null}
      </View>
    );
  }
  return (
    <View className="gap-2">
      <Text variant="muted">
        {t(
          enabled
            ? 'profile.providerKeys.kiloCreditsFallback.descriptionEnabled'
            : 'profile.providerKeys.kiloCreditsFallback.descriptionDisabled'
        )}
      </Text>
      <Text variant="muted">{t('profile.providerKeys.kiloCreditsFallback.scopeNote')}</Text>
      {canEdit ? null : (
        <Text variant="muted">{t('profile.providerKeys.kiloCreditsFallback.readOnly')}</Text>
      )}
    </View>
  );
}

/**
 * The fall-back-to-Kilo-credits card for an organization. The view owns the
 * four states so the design-gate fixture can render each one without a backend.
 */
export function ByokKiloCreditsFallbackCardView({
  enabled,
  canEdit,
  isPending = false,
  loadFailed = false,
  isRetrying = false,
  onRetry,
  onChange,
}: Readonly<{
  /** `undefined` while the setting loads or when its read failed. */
  enabled: boolean | undefined;
  /** Organization owners and admins edit it; every other member reads it. */
  canEdit: boolean;
  isPending?: boolean;
  loadFailed?: boolean;
  isRetrying?: boolean;
  onRetry?: () => void;
  onChange?: (enabled: boolean) => void;
}>) {
  const { t } = useTranslation();
  const title = t('profile.providerKeys.kiloCreditsFallback.title');

  return (
    <Card>
      <View className="flex-row items-center justify-between gap-3">
        <Text variant="small" className={canEdit ? 'min-w-0 flex-1' : 'min-w-0 flex-1 text-ink2'}>
          {title}
        </Text>
        <FallbackTrailing
          enabled={enabled}
          canEdit={canEdit}
          isPending={isPending}
          loadFailed={loadFailed}
          title={title}
          onChange={onChange}
        />
      </View>
      <FallbackBody
        enabled={enabled}
        canEdit={canEdit}
        loadFailed={loadFailed}
        isRetrying={isRetrying}
        onRetry={onRetry}
      />
    </Card>
  );
}

/**
 * The organization's fall-back-to-Kilo-credits setting. The server limits
 * changes to owners and admins, while any member may read the setting.
 */
export function ByokKiloCreditsFallbackCard({
  organizationId,
  canEdit,
}: Readonly<{ organizationId: string; canEdit: boolean }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const queryInput = { organizationId };
  const queryKey = trpc.byok.getKiloCreditsFallback.queryKey(queryInput);
  const query = useQuery(trpc.byok.getKiloCreditsFallback.queryOptions(queryInput));
  const generationKey = `byok.kiloCreditsFallback:${organizationId}`;
  const retryable = query.isError && isRetryableTrpcError(query.error);

  const setFallbackOptions = trpc.byok.setKiloCreditsFallback.mutationOptions({
    onMutate: async input => {
      const authEpoch = operationEpochs.get(input) ?? currentAuthEpoch();
      operationEpochs.set(input, authEpoch);
      if (!isCurrentMutationEpoch(authEpoch)) {
        return undefined;
      }
      await queryClient.cancelQueries({ queryKey });
      if (!isCurrentMutationEpoch(authEpoch)) {
        return undefined;
      }
      const generation = nextMutationGeneration(generationKey);
      const previous = queryClient.getQueryData<KiloCreditsFallback>(queryKey);
      if (previous !== undefined) {
        queryClient.setQueryData<KiloCreditsFallback>(queryKey, {
          ...previous,
          enabled: input.enabled,
        });
      }
      return { previous, generation, authEpoch };
    },
    onError: (error, input, context) => {
      const authEpoch = context?.authEpoch ?? operationEpochs.get(input);
      if (
        context &&
        isCurrentMutationEpoch(authEpoch) &&
        isLatestMutationGeneration(generationKey, context.generation) &&
        context.previous !== undefined
      ) {
        queryClient.setQueryData<KiloCreditsFallback>(queryKey, context.previous);
      }
      if (isCurrentMutationEpoch(authEpoch)) {
        toast.error(readTrpcErrorField(error, 'message') ?? t('common.somethingWentWrong'));
      }
    },
    // eslint-disable-next-line max-params -- React Query passes (data, error, variables, context)
    onSettled: (_result, _error, input, context) => {
      const authEpoch = context?.authEpoch ?? operationEpochs.get(input);
      if (isCurrentMutationEpoch(authEpoch)) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  const setFallback = useMutation({
    ...setFallbackOptions,
    mutationFn: async (input, context) => {
      const epoch = operationEpochs.get(input);
      assertCurrentMutationEpoch(epoch);
      if (!setFallbackOptions.mutationFn) {
        throw new Error('No mutationFn found');
      }
      const result = await settleCurrentMutation(
        epoch,
        setFallbackOptions.mutationFn(input, context)
      );
      return result;
    },
  });

  const enabled = setFallback.isPending ? setFallback.variables.enabled : query.data?.enabled;

  return (
    <ByokKiloCreditsFallbackCardView
      enabled={enabled}
      canEdit={canEdit}
      isPending={setFallback.isPending}
      loadFailed={query.isError}
      isRetrying={query.isFetching}
      onRetry={
        retryable
          ? () => {
              void query.refetch();
            }
          : undefined
      }
      onChange={next => {
        if (!canEdit) {
          return;
        }
        const variables = { organizationId, enabled: next };
        operationEpochs.set(variables, currentAuthEpoch());
        setFallback.mutate(variables);
      }}
    />
  );
}
