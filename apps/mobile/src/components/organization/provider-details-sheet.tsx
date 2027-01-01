/* eslint-disable max-lines -- one sheet presents provider metadata, data-policy badges, locations and per-model bulk controls with all four UI states. */
import { type AuditRegionTag } from '@kilocode/app-shared/organizations';
import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';
import { normalizeInferenceProviderId } from '@kilocode/app-shared/organizations/model-access-providers';
import { type ReactNode, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { PackageSearch } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Sheet } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  type CatalogModel,
  type ModelAccessDraft,
  type ModelRow,
  modelRowNote,
  setModelsAllowed,
  toggleModel,
  toggleProvider,
} from '@/lib/organization/model-access';
import {
  findProviderDetails,
  type ProviderDetailsPayload,
  providerInferenceRegions,
  type ProviderModelRow,
  providerModelRows,
  providerModelSelectionState,
} from '@/lib/organization/provider-details';
import {
  buildProviderMetadata,
  type ProviderPolicyBadge,
  providerPolicyBadges,
} from '@/lib/organization/provider-filters';
import { cn } from '@/lib/utils';

const POLICY_BADGE_KEYS = {
  noTraining: 'organizationModelAccess.providerFilterNoTraining',
  zdr: 'organizationModelAccess.badgeZdr',
  safetyOnly: 'organizationModelAccess.providerBadgeSafetyOnly',
  byokRequired: 'organizationModelAccess.providerBadgeByokRequired',
} satisfies Record<ProviderPolicyBadge, string>;

const REGION_KEYS = {
  us: 'organizationModelAccess.region.us',
  eu: 'organizationModelAccess.region.eu',
  au: 'organizationModelAccess.region.au',
  jp: 'organizationModelAccess.region.jp',
} satisfies Record<AuditRegionTag, string>;

function modelSubtitle(model: ProviderModelRow): string | undefined {
  if (model.variantId !== undefined && model.variantId !== model.name) {
    return model.variantId;
  }
  return model.name === model.id ? undefined : model.id;
}

/**
 * The native provider details sheet opened from an organization Providers row.
 * It shows the provider's data-policy guarantees, BYOK-only status, locations
 * and the models the provider serves, with per-model and bulk switches bound to
 * the shared model-access draft.
 */
export function ProviderDetailsSheet({
  visible,
  providerSlug,
  providerName,
  details,
  catalog,
  modelRows,
  draft,
  onChange,
  disabled,
  isPending,
  isError,
  isFetching,
  onRetry,
  onClose,
}: Readonly<{
  visible: boolean;
  providerSlug: string;
  providerName?: string;
  details: ProviderDetailsPayload | undefined;
  catalog: readonly CatalogModel[];
  modelRows: readonly ModelRow[];
  draft: ModelAccessDraft;
  onChange: (next: ModelAccessDraft) => void;
  disabled: boolean;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  onRetry: () => void;
  onClose: () => void;
}>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  // Reserve the header and a scrim margin so a content-sized sheet stops below the
  // status bar, while still bounding a long model list inside the scroll view.
  const scrollMaxHeight = Math.max(
    240,
    Math.min(560, windowHeight - insets.top - insets.bottom - 140)
  );
  const provider = findProviderDetails(details, providerSlug);
  const displayName =
    provider?.displayName ??
    (providerName !== undefined && providerName.trim() !== '' ? providerName : undefined) ??
    (providerSlug.trim() !== '' ? providerSlug : t('organizationModelAccess.providerDetails'));
  const slug = provider?.slug ?? providerSlug;
  const enabledModelIds = new Set(
    [...draft.modelAllowList, ...(draft.pendingAutoEnable ?? [])].map(id => normalizeModelId(id))
  );
  const policySummary =
    provider === undefined
      ? undefined
      : buildProviderMetadata([provider], enabledModelIds).get(
          normalizeInferenceProviderId(provider.slug)
        );
  // The sheet renders BYOK-only status in its own section, so the policy badge
  // row keeps only the data-policy guarantees, matching web `ProviderPolicyTags`.
  const badges =
    provider === undefined || policySummary === undefined
      ? []
      : providerPolicyBadges({ ...policySummary, byokOnly: false });
  const regions = provider === undefined ? [] : providerInferenceRegions(provider);
  const models = providerModelRows({
    providerSlug,
    catalog,
    rows: modelRows,
    details: provider,
    pendingAutoEnable: draft.pendingAutoEnable,
  });
  const selection = providerModelSelectionState(models, draft);
  const allowedProviders = new Set(
    draft.providerAllowList.map(slugEntry => normalizeInferenceProviderId(slugEntry))
  );
  const allowedModelIds = new Set(draft.modelAllowList.map(id => normalizeModelId(id)));
  // A failed query holds no cached data, so TanStack Query flips back to pending
  // during a retry. Keep the failure and its loading Retry visible until data
  // arrives, scoped to the provider this sheet opened.
  const failureRef = useRef<{ slug: string; failed: boolean }>({
    slug: providerSlug,
    failed: false,
  });
  if (failureRef.current.slug !== providerSlug) {
    failureRef.current = { slug: providerSlug, failed: false };
  }
  if (details === undefined && isError) {
    failureRef.current.failed = true;
  } else if (details !== undefined) {
    failureRef.current.failed = false;
  }
  const failed = details === undefined && failureRef.current.failed;
  const loading = details === undefined && isPending && !failed;

  let body: ReactNode = null;
  if (loading) {
    body = (
      <View className="gap-4">
        <View className="gap-2">
          <View className="flex-row gap-2">
            <Skeleton className="h-5 w-20 rounded-full bg-muted-soft" />
            <Skeleton className="h-5 w-16 rounded-full bg-muted-soft" />
          </View>
          <Skeleton className="h-4 w-full bg-muted-soft" />
          <Skeleton className="h-4 w-32 bg-muted-soft" />
        </View>
        <RowGroup>
          {[0, 1, 2].map(index => (
            <RowSkeleton key={index} subtitle trailing="switch" />
          ))}
        </RowGroup>
      </View>
    );
  } else if (failed) {
    body = (
      <QueryError
        compact
        placement="top"
        inset="none"
        title={t('organizationModelAccess.providerMetadataError')}
        onRetry={onRetry}
        isRetrying={isFetching}
      />
    );
  } else {
    body = (
      <>
        <RowGroup>
          <PreferenceRow
            title={t('organizationModelAccess.providerEnabled')}
            accessibilityLabel={t('organizationModelAccess.providerToggleA11y', {
              provider: displayName,
            })}
            value={allowedProviders.has(normalizeInferenceProviderId(providerSlug))}
            disabled={disabled}
            onValueChange={next => {
              if (!disabled) {
                onChange(toggleProvider(draft, providerSlug, next));
              }
            }}
          />
        </RowGroup>
        {badges.length > 0 ? (
          <View className="flex-row flex-wrap gap-2">
            {badges.map(badge => (
              <View
                key={badge}
                className={cn(
                  'rounded-full border px-2 py-0.5',
                  badge === 'safetyOnly'
                    ? 'border-warn-tile-border bg-warn-tile-bg'
                    : 'border-good-tile-border bg-good-tile-bg'
                )}
              >
                <Text
                  className={cn(
                    'text-xs font-medium',
                    badge === 'safetyOnly' ? 'text-warn' : 'text-good'
                  )}
                >
                  {t(POLICY_BADGE_KEYS[badge])}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
        {provider?.byokOnly === true ? (
          <View className="gap-1">
            <View className="flex-row">
              <View className="rounded-full border border-border bg-secondary px-2 py-0.5">
                <Text className="text-xs font-medium text-foreground">
                  {t('organizationModelAccess.byokOnly')}
                </Text>
              </View>
            </View>
            <Text variant="caption">{t('organizationModelAccess.byokOnlyDescription')}</Text>
          </View>
        ) : null}
        {provider !== undefined && (provider.headquarters !== undefined || regions.length > 0) ? (
          <View className="gap-1">
            {provider.headquarters !== undefined ? (
              <Text variant="caption">
                {t('organizationModelAccess.providerFilterLocation')}:{' '}
                <Text className="text-foreground">{provider.headquarters}</Text>
              </Text>
            ) : null}
            {regions.length > 0 ? (
              <Text variant="caption">
                {t('organizationModelAccess.inferenceRegions')}:{' '}
                <Text className="text-foreground">
                  {regions.map(region => t(REGION_KEYS[region])).join(', ')}
                </Text>
              </Text>
            ) : null}
          </View>
        ) : null}
        {models.length === 0 ? (
          <EmptyState
            icon={PackageSearch}
            title={t('organizationModelAccess.providerDetailsEmpty')}
            description={t('organizationModelAccess.providerDetailsEmptyDescription')}
            placement="top"
            inset="none"
          />
        ) : (
          <View className="gap-2">
            <Text variant="caption">{t('organizationModelAccess.providerModelsDescription')}</Text>
            <View className="flex-row flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={disabled || selection.allEnabled || selection.editableIds.length === 0}
                onPress={() => {
                  onChange(setModelsAllowed(draft, selection.editableIds, true));
                }}
              >
                <Text>{t('organizationModelAccess.selectAll')}</Text>
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={disabled || selection.noneEnabled}
                onPress={() => {
                  onChange(setModelsAllowed(draft, selection.editableIds, false));
                }}
              >
                <Text>{t('organizationModelAccess.deselectAll')}</Text>
              </Button>
            </View>
            <RowGroup>
              {models.map(model => {
                const note = [
                  modelRowNote(model, t),
                  model.pendingAutoEnable
                    ? t('organizationModelAccess.pendingAutoEnable')
                    : undefined,
                ]
                  .filter((line): line is string => line !== undefined)
                  .join(' · ');
                return (
                  <PreferenceRow
                    key={model.id}
                    title={model.name}
                    subtitle={modelSubtitle(model)}
                    note={note === '' ? undefined : note}
                    accessibilityLabel={t('organizationModelAccess.modelToggleA11y', {
                      model: model.name,
                    })}
                    value={model.exempt || allowedModelIds.has(normalizeModelId(model.id))}
                    disabled={disabled || model.exempt}
                    onValueChange={next => {
                      if (!disabled && !model.exempt) {
                        onChange(toggleModel(draft, model.id, next));
                      }
                    }}
                  />
                );
              })}
            </RowGroup>
          </View>
        )}
      </>
    );
  }

  return (
    <Sheet visible={visible} onClose={onClose} dismissGestures={false}>
      <SheetHeader
        title={displayName}
        eyebrow={slug.trim() === '' ? undefined : slug}
        variant="close"
        onDone={onClose}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <ScrollView
        nestedScrollEnabled
        style={{ maxHeight: scrollMaxHeight }}
        contentContainerStyle={{ paddingBottom: insets.bottom }}
      >
        <View className="gap-4 px-4 pb-6 pt-3">{body}</View>
      </ScrollView>
    </Sheet>
  );
}
