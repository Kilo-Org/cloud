import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { organizationErrorMessage } from '@/lib/server-error-copy';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

const FALLBACK_GENERATION_KEY = 'byok.getKiloCreditsFallback';

type KiloCreditsFallback = { enabled: boolean };

type OptimisticFallback = {
  generation: number;
  previous: KiloCreditsFallback | undefined;
};

type ByokKiloCreditsFallbackCardViewProps = Readonly<{
  /** `undefined` while the setting loads. */
  enabled: boolean | undefined;
  /** Whether the viewer may change the setting; members may only read it. */
  canEdit: boolean;
  isPending?: boolean;
  loadFailed?: boolean;
  isRetrying?: boolean;
  onRetry?: () => void;
  onChange?: (enabled: boolean) => void;
}>;

/** The organization's fallback-to-Kilo-credits switch, in each load and role state. */
export function ByokKiloCreditsFallbackCardView({
  enabled,
  canEdit,
  isPending = false,
  loadFailed = false,
  isRetrying = false,
  onRetry,
  onChange,
}: ByokKiloCreditsFallbackCardViewProps) {
  const { t } = useTranslation();
  const title = t('profile.providerKeys.kiloCreditsFallback.title');
  const disabled = !canEdit || isPending;

  return (
    <Card>
      <View className="flex-row items-center justify-between gap-3">
        <Text
          variant="heading"
          className={cn('min-w-0 flex-1', disabled && 'text-muted-foreground')}
        >
          {title}
        </Text>
        {enabled === undefined && !loadFailed ? (
          <Skeleton className="h-8 w-14 rounded-full" />
        ) : null}
        {enabled !== undefined
          ? renderRowTrailing({
              kind: 'switch',
              value: enabled,
              disabled,
              accessibilityLabel: title,
              accessibilityState: {
                checked: enabled,
                disabled,
                busy: isPending,
              },
              onValueChange: onChange ?? (() => undefined),
            })
          : null}
      </View>
      {enabled === undefined && loadFailed ? (
        <QueryError
          compact
          placement="static"
          variant="neutral"
          title={t('profile.providerKeys.kiloCreditsFallback.loadErrorTitle')}
          message={t('organization.boundary.loadErrorMessage')}
          onRetry={onRetry}
          isRetrying={isRetrying}
        />
      ) : null}
      {enabled === undefined && !loadFailed ? (
        <View className="gap-2">
          <Skeleton className="h-4 w-full rounded" />
          <Skeleton className="h-4 w-3/4 rounded" />
        </View>
      ) : null}
      {enabled !== undefined ? (
        <>
          <Text variant="muted">
            {enabled
              ? t('profile.providerKeys.kiloCreditsFallback.descriptionEnabled')
              : t('profile.providerKeys.kiloCreditsFallback.descriptionDisabled')}
          </Text>
          <Text variant="muted">{t('profile.providerKeys.kiloCreditsFallback.scopeNote')}</Text>
          {!canEdit ? (
            <Text variant="muted">{t('profile.providerKeys.kiloCreditsFallback.readOnly')}</Text>
          ) : null}
        </>
      ) : null}
    </Card>
  );
}

/**
 * The organization's fallback-to-Kilo-credits setting. `canEdit` only hides
 * the control: the server limits an organization's setting to its owners and
 * admins.
 */
export function ByokKiloCreditsFallbackCard({
  organizationId,
  canEdit,
}: Readonly<{
  organizationId: string;
  canEdit: boolean;
}>) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const input = { organizationId };
  const fallbackKey = trpc.byok.getKiloCreditsFallback.queryKey(input);
  const fallbackQuery = useQuery(trpc.byok.getKiloCreditsFallback.queryOptions(input));
  const mutation = useMutation(
    trpc.byok.setKiloCreditsFallback.mutationOptions({
      onMutate: async (next): Promise<OptimisticFallback> => {
        await queryClient.cancelQueries({ queryKey: fallbackKey });
        const generation = nextMutationGeneration(FALLBACK_GENERATION_KEY);
        const previous = queryClient.getQueryData<KiloCreditsFallback>(fallbackKey);
        queryClient.setQueryData<KiloCreditsFallback>(fallbackKey, { enabled: next.enabled });
        return { generation, previous };
      },
      onError: (error, _next, context) => {
        if (context && isLatestMutationGeneration(FALLBACK_GENERATION_KEY, context.generation)) {
          queryClient.setQueryData(fallbackKey, context.previous);
        }
        toast.error(organizationErrorMessage(error));
      },
      onSettled: () => {
        void queryClient.invalidateQueries(trpc.byok.getKiloCreditsFallback.pathFilter());
      },
    })
  );

  return (
    <ByokKiloCreditsFallbackCardView
      enabled={fallbackQuery.data?.enabled}
      canEdit={canEdit}
      isPending={mutation.isPending}
      loadFailed={fallbackQuery.isError}
      isRetrying={fallbackQuery.isFetching}
      onRetry={() => {
        void fallbackQuery.refetch();
      }}
      onChange={enabled => {
        mutation.mutate({ organizationId, enabled });
      }}
    />
  );
}
