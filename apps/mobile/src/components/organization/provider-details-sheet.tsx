/* eslint-disable max-lines -- one provider-details sheet owns the four phases, the policy summary, the served-model list, and the draft callbacks. */
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type TFunction } from 'i18next';
import { type ComponentProps, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { I18nManager, Platform, useColorScheme, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { SearchX } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SectionHeader } from '@/components/ui/section-header';
import { Switch } from '@/components/ui/switch';
import { Text } from '@/components/ui/text';
import { TOUCH_TARGET_OVERHANG_DP } from '@/lib/a11y/tap-target';
import { selectionHaptic } from '@/lib/haptics';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useModelsByProvider } from '@/lib/hooks/use-org-settings-queries';
import { type ModelAccessDraft } from '@/lib/organization/model-access';
import {
  allowedModelIdSet,
  deriveProviderDetailsPhase,
  isExemptProviderModel,
  PROVIDER_REGION_KEYS,
  providerDescriptionKey,
  type ProviderDetailsModel,
  type ProviderDetailsPhase,
  providerIsEnabled,
  providerModelBulkState,
  providerPolicySummary,
} from '@/lib/organization/provider-details';
import { cn } from '@/lib/utils';

const listStyle = { flex: 1 } satisfies ViewStyle;

// A row hosts the switch without letting its 44pt control deepen the row; the
// negative margin is the one `row-trailing.tsx` applies to its own switch slot.
const SWITCH_ROW_STYLE = {
  marginVertical: -TOUCH_TARGET_OVERHANG_DP,
} as const;

const MIRRORED_SWITCH_STYLE = {
  transform: [{ scaleX: -1 }],
} as const;

/**
 * The row switch with the Android RTL mirror. Android's native switch keeps its
 * LTR thumb side inside an RTL sheet while the row around it mirrors, so the
 * Android control flips around its own centre when the interface is RTL. iOS
 * mirrors `UISwitch` itself and is left alone.
 */
export function AccessSwitch({ style, onValueChange, ...props }: ComponentProps<typeof Switch>) {
  const mirrored = Platform.OS === 'android' && I18nManager.isRTL;
  return (
    <Switch
      {...props}
      style={[SWITCH_ROW_STYLE, style, mirrored ? MIRRORED_SWITCH_STYLE : undefined]}
      onValueChange={
        onValueChange === undefined
          ? undefined
          : next => {
              selectionHaptic();
              void onValueChange(next);
            }
      }
    />
  );
}

type PolicyTagTone = 'good' | 'warn' | 'neutral';

const POLICY_TAG_CLASS = {
  good: 'border-good-tile-border bg-good-tile-bg',
  warn: 'border-warn-tile-border bg-warn-tile-bg',
  neutral: 'border-border bg-hair-soft',
} as const satisfies Record<PolicyTagTone, string>;

const POLICY_TAG_TEXT_CLASS = {
  good: 'text-good',
  warn: 'text-warn',
  neutral: 'text-muted-foreground',
} as const satisfies Record<PolicyTagTone, string>;

function PolicyTag({ label, tone = 'good' }: Readonly<{ label: string; tone?: PolicyTagTone }>) {
  return (
    <View className={cn('shrink-0 rounded-full border px-2 py-0.5', POLICY_TAG_CLASS[tone])}>
      <Text variant="caption" className={POLICY_TAG_TEXT_CLASS[tone]}>
        {label}
      </Text>
    </View>
  );
}

function PolicyTags({
  noTraining,
  zdr,
  safetyRetention,
  t,
}: Readonly<{
  noTraining: boolean;
  zdr: boolean;
  safetyRetention: boolean;
  t: TFunction;
}>) {
  if (!noTraining && !zdr) {
    return null;
  }
  const zdrLabel = safetyRetention
    ? t('organizationModelAccess.providerDetails.safetyOnly')
    : t('organizationModelAccess.providerDetails.zdr');
  return (
    <View className="flex-row flex-wrap items-center gap-2">
      {noTraining ? (
        <PolicyTag label={t('organizationModelAccess.providerDetails.noTraining')} />
      ) : null}
      {zdr ? <PolicyTag tone={safetyRetention ? 'warn' : 'good'} label={zdrLabel} /> : null}
    </View>
  );
}

function ModelMeta({
  model,
  byok,
  showGatewayAvailability,
  t,
}: Readonly<{
  model: ProviderDetailsModel;
  byok: boolean;
  showGatewayAvailability: boolean;
  t: TFunction;
}>) {
  const showRequirements = byok || (showGatewayAvailability && model.openRouterRequired);
  const regionLabel =
    showGatewayAvailability && model.inferenceRegions.length > 0
      ? t('organizationModelAccess.providerDetails.regions', {
          regions: model.inferenceRegions.map(region => t(PROVIDER_REGION_KEYS[region])).join(', '),
        })
      : null;
  return (
    <View className="mt-1.5 gap-1">
      {showRequirements || model.noTraining || model.zdr ? (
        <View className="flex-row flex-wrap items-center gap-2">
          <PolicyTags
            noTraining={model.noTraining}
            zdr={model.zdr}
            safetyRetention={model.safetyRetention}
            t={t}
          />
          {byok ? (
            <PolicyTag
              tone="neutral"
              label={t('organizationModelAccess.providerDetails.byokRequired')}
            />
          ) : null}
          {showGatewayAvailability && model.openRouterRequired ? (
            <PolicyTag
              tone="neutral"
              label={t('organizationModelAccess.providerDetails.openRouterRequired')}
            />
          ) : null}
        </View>
      ) : null}
      <Text variant="caption">
        {byok
          ? t('organizationModelAccess.providerDetails.billedByProvider')
          : t('organizationModelAccess.providerDetails.priceLine', {
              prompt: model.promptPrice,
              completion: model.completionPrice,
            })}
      </Text>
      {regionLabel === null ? null : <Text variant="caption">{regionLabel}</Text>}
    </View>
  );
}

type ProviderDetailsViewProps = Readonly<{
  visible: boolean;
  providerSlug: string;
  fallbackName: string;
  phase: ProviderDetailsPhase;
  showGatewayAvailability: boolean;
  /** Whether the reader may edit model access in the draft. */
  canEdit: boolean;
  /** Whether the provider's own switch is unavailable (catalog incomplete or saving). */
  providerToggleDisabled: boolean;
  draft: ModelAccessDraft;
  onToggleProviderEnabled: (providerSlug: string, nextEnabled: boolean) => void;
  onToggleModelAllowed: (modelId: string, nextAllowed: boolean) => void;
  onSetModelsAllowed: (modelIds: readonly string[], nextAllowed: boolean) => void;
  onClose: () => void;
  onRetry: () => void;
  isRetrying?: boolean;
}>;

/**
 * The provider details surface: the provider's policy, access switch, and its
 * served models with pricing, privacy tags, gateway-gated regions, and bulk
 * model actions. All edits feed the form's durable draft through the callbacks.
 */
export function ProviderDetailsView({
  visible,
  providerSlug,
  fallbackName,
  phase,
  showGatewayAvailability,
  canEdit,
  providerToggleDisabled,
  draft,
  onToggleProviderEnabled,
  onToggleModelAllowed,
  onSetModelsAllowed,
  onClose,
  onRetry,
  isRetrying = false,
}: ProviderDetailsViewProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const colors = useThemeColors();
  const isDark = useColorScheme() === 'dark';
  const provider = phase.kind === 'ready' ? phase.provider : null;
  const title = provider?.displayName ?? fallbackName;

  const allowedIds = useMemo(() => allowedModelIdSet(draft), [draft]);
  const policy = useMemo(
    () =>
      provider === null
        ? { noTraining: false, zdr: false, safetyRetention: false }
        : providerPolicySummary(provider, draft),
    [draft, provider]
  );
  const bulk = useMemo(
    () =>
      provider === null
        ? { selectableIds: [], hasModels: false, allAllowed: false, noModelsAllowed: false }
        : providerModelBulkState(provider, draft),
    [draft, provider]
  );

  const renderBody = () => {
    if (phase.kind === 'loading') {
      return (
        <View className="flex-1 px-4 pt-3">
          <RowGroup>
            {[0, 1, 2, 3].map(index => (
              <RowSkeleton key={index} subtitle trailing="switch" />
            ))}
          </RowGroup>
        </View>
      );
    }
    if (phase.kind === 'error') {
      return (
        <QueryError
          className="bg-background"
          title={t('organizationModelAccess.providerDetails.loadError')}
          onRetry={onRetry}
          isRetrying={isRetrying}
        />
      );
    }
    if (phase.kind === 'empty') {
      const noProvider = phase.reason === 'provider';
      return (
        <EmptyState
          placement="center"
          icon={SearchX}
          title={
            noProvider
              ? t('organizationModelAccess.providerDetails.emptyProviderTitle')
              : t('common.noModelsAvailable')
          }
          description={
            noProvider
              ? t('organizationModelAccess.providerDetails.emptyProviderDescription')
              : t('organizationModelAccess.providerDetails.emptyModelsDescription')
          }
        />
      );
    }
    const readyProvider = phase.provider;
    const descriptionKey = providerDescriptionKey(readyProvider.slug);
    const providerEnabled = providerIsEnabled(draft, readyProvider.slug);
    const providerAccessLabel = t('organizationModelAccess.providerDetails.providerAccess');
    // The list row sits on a card surface, so the light palette needs the same
    // darker off-track PreferenceRow paints beside a white grip.
    const providerSwitchColors =
      isDark || providerToggleDisabled
        ? undefined
        : {
            thumbColor: colors.primaryForeground,
            trackColor: { false: colors.mutedForeground, true: colors.primary },
          };
    const listHeader = (
      <View className="gap-3 pb-3 pt-3">
        {descriptionKey === undefined ? null : <Text>{t(descriptionKey)}</Text>}
        <View className="flex-row flex-wrap items-center gap-2">
          {readyProvider.byokOnly ? (
            <PolicyTag
              tone="neutral"
              label={t('organizationModelAccess.providerDetails.byokRequired')}
            />
          ) : null}
          <PolicyTags
            noTraining={policy.noTraining}
            zdr={policy.zdr}
            safetyRetention={policy.safetyRetention}
            t={t}
          />
        </View>
        {readyProvider.byokOnly ? (
          <Text variant="caption">
            {t('organizationModelAccess.providerDetails.byokOnlyDescription')}
          </Text>
        ) : null}
        {readyProvider.headquarters === undefined ? null : (
          <Text variant="caption">
            {t('organizationModelAccess.providerDetails.headquarters', {
              country: readyProvider.headquarters,
            })}
          </Text>
        )}
        {canEdit ? null : (
          <Text variant="caption">{t('organizationModelAccess.providerDetails.viewOnly')}</Text>
        )}
        <RowGroup>
          <RowFrame
            className="gap-2"
            pressTarget="content"
            disabled={providerToggleDisabled}
            onPress={() => {
              if (providerToggleDisabled) {
                return;
              }
              selectionHaptic();
              onToggleProviderEnabled(readyProvider.slug, !providerEnabled);
            }}
            trailing={{
              kind: 'node',
              node: (
                <AccessSwitch
                  value={providerEnabled}
                  disabled={providerToggleDisabled}
                  accessibilityLabel={providerAccessLabel}
                  accessibilityState={{
                    disabled: providerToggleDisabled,
                    checked: providerEnabled,
                  }}
                  thumbColor={providerSwitchColors?.thumbColor}
                  trackColor={providerSwitchColors?.trackColor}
                  onValueChange={next => {
                    if (providerToggleDisabled) {
                      return;
                    }
                    onToggleProviderEnabled(readyProvider.slug, next);
                  }}
                />
              ),
            }}
          >
            <Text
              className={cn(
                'text-sm font-medium',
                providerToggleDisabled && 'text-muted-foreground'
              )}
            >
              {providerAccessLabel}
            </Text>
          </RowFrame>
        </RowGroup>
        <View className="gap-2">
          {canEdit ? (
            <Text variant="caption">{t('organizationModelAccess.providerDetails.editNote')}</Text>
          ) : null}
          <View className="flex-row flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={!canEdit || !bulk.hasModels || bulk.allAllowed}
              onPress={() => {
                if (!canEdit) {
                  return;
                }
                onSetModelsAllowed(bulk.selectableIds, true);
              }}
            >
              <Text>{t('organizationModelAccess.providerDetails.selectAll')}</Text>
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!canEdit || !bulk.hasModels || bulk.noModelsAllowed}
              onPress={() => {
                if (!canEdit) {
                  return;
                }
                onSetModelsAllowed(bulk.selectableIds, false);
              }}
            >
              <Text>{t('organizationModelAccess.providerDetails.deselectAll')}</Text>
            </Button>
          </View>
        </View>
        <SectionHeader label={t('organizationModelAccess.tabModels')} />
      </View>
    );

    return (
      <View className="flex-1 px-4">
        <FlashList
          data={readyProvider.models}
          keyExtractor={(model: ProviderDetailsModel) => model.variantId}
          renderItem={({ item, index }: ListRenderItemInfo<ProviderDetailsModel>) => {
            const modelId = normalizeModelId(item.modelId);
            const exempt = isExemptProviderModel(modelId);
            const allowed = allowedIds.has(modelId);
            const canToggle = canEdit && !exempt;
            return (
              <RowGroupItem
                position={rowGroupPosition({
                  first: index === 0,
                  last: index === readyProvider.models.length - 1,
                })}
              >
                <RowFrame
                  title={item.modelName}
                  subtitle={{
                    text: item.variantId,
                    face: 'mono',
                    numberOfLines: 1,
                    ellipsizeMode: 'middle',
                  }}
                  footer={
                    <ModelMeta
                      model={item}
                      byok={readyProvider.byokOnly}
                      showGatewayAvailability={showGatewayAvailability}
                      t={t}
                    />
                  }
                  trailing={{
                    kind: 'node',
                    node: (
                      <AccessSwitch
                        value={exempt || allowed}
                        disabled={!canToggle}
                        accessibilityLabel={item.modelName}
                        accessibilityState={{
                          disabled: !canToggle,
                          checked: exempt || allowed,
                        }}
                        onValueChange={next => {
                          if (!canToggle) {
                            return;
                          }
                          onToggleModelAllowed(item.modelId, next);
                        }}
                      />
                    ),
                  }}
                />
              </RowGroupItem>
            );
          }}
          style={listStyle}
          contentContainerClassName="pb-6"
          ListHeaderComponent={listHeader}
          ListFooterComponent={<View style={{ height: insets.bottom }} pointerEvents="none" />}
        />
      </View>
    );
  };

  return (
    <SessionPageSheet visible={visible} onClose={onClose} dismissible>
      <SheetHeader
        title={title}
        eyebrow={providerSlug}
        variant="close"
        topInset="ios-page-sheet"
        onDone={onClose}
      />
      {renderBody()}
    </SessionPageSheet>
  );
}

type ProviderDetailsSheetProps = Readonly<{
  visible: boolean;
  providerSlug: string;
  fallbackName: string;
  showGatewayAvailability: boolean;
  canEdit: boolean;
  providerToggleDisabled: boolean;
  draft: ModelAccessDraft;
  onToggleProviderEnabled: (providerSlug: string, nextEnabled: boolean) => void;
  onToggleModelAllowed: (modelId: string, nextAllowed: boolean) => void;
  onSetModelsAllowed: (modelIds: readonly string[], nextAllowed: boolean) => void;
  onClose: () => void;
}>;

/**
 * The provider details entry point. The models-by-provider query stays disabled
 * until the sheet opens, so the Providers and models screen never waits for it.
 */
export function ProviderDetailsSheet({
  visible,
  providerSlug,
  fallbackName,
  showGatewayAvailability,
  canEdit,
  providerToggleDisabled,
  draft,
  onToggleProviderEnabled,
  onToggleModelAllowed,
  onSetModelsAllowed,
  onClose,
}: ProviderDetailsSheetProps) {
  const query = useModelsByProvider(visible);
  const phase = useMemo(
    () =>
      deriveProviderDetailsPhase({
        isPending: query.isPending,
        isError: query.isError,
        data: query.data,
        providerSlug,
      }),
    [providerSlug, query.data, query.isError, query.isPending]
  );
  return (
    <ProviderDetailsView
      visible={visible}
      providerSlug={providerSlug}
      fallbackName={fallbackName}
      phase={phase}
      showGatewayAvailability={showGatewayAvailability}
      canEdit={canEdit}
      providerToggleDisabled={providerToggleDisabled}
      draft={draft}
      onToggleProviderEnabled={onToggleProviderEnabled}
      onToggleModelAllowed={onToggleModelAllowed}
      onSetModelsAllowed={onSetModelsAllowed}
      onClose={onClose}
      onRetry={() => {
        void query.refetch();
      }}
      isRetrying={query.isFetching}
    />
  );
}
