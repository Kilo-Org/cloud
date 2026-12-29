/* eslint-disable max-lines -- one sheet owns its connected draft bindings, four states and provider cards. */
import { type ReactNode, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View } from 'react-native';

import { MarkdownText } from '@/components/agents/markdown-text';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Globe, KeyRound, PackageSearch } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { ScreenFooter } from '@/components/ui/screen-footer';
import { Sheet } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';
import { useModelProviderDetails } from '@/lib/hooks/use-org-settings-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  type AvailableModel,
  type ModelAccessDraft,
  toggleModel,
  toggleProvider,
} from '@/lib/organization/model-access';
import {
  type ModelDetailsOffering,
  type ModelDetailsProjection,
  projectModelDetails,
} from '@/lib/organization/model-details';
import { cn } from '@/lib/utils';

const REGION_KEYS = {
  us: 'organizationModelAccess.region.us',
  eu: 'organizationModelAccess.region.eu',
  au: 'organizationModelAccess.region.au',
  jp: 'organizationModelAccess.region.jp',
} as const;

type RegionKey = keyof typeof REGION_KEYS;

type ModelDetailsPhase = 'loading' | 'error' | 'empty' | 'ready';

type ModelDetailsSheetModel = Readonly<{ id: string; name: string; exempt?: boolean }>;

type ModelDetailsSheetViewProps = Readonly<{
  visible: boolean;
  model: ModelDetailsSheetModel;
  phase: ModelDetailsPhase;
  details: ModelDetailsProjection;
  modelAllowed: boolean;
  enabledProviderSlugs: ReadonlySet<string>;
  controlsDisabled: boolean;
  onModelAllowedChange: (next: boolean) => void;
  onProviderEnabledChange: (providerSlug: string, next: boolean) => void;
  onRetry?: () => void;
  onClose: () => void;
}>;

function regionKey(region: string): string {
  return region in REGION_KEYS ? REGION_KEYS[region as RegionKey] : region;
}

const BADGE_TONE_CLASS = {
  good: 'border-good-tile-border bg-good-tile-bg',
  warn: 'border-warn-tile-border bg-warn-tile-bg',
  muted: 'border-border bg-secondary',
} as const;

const BADGE_TEXT_CLASS = {
  good: 'text-good',
  warn: 'text-warn',
  muted: 'text-muted-foreground',
} as const;

function Badge({ label, tone }: Readonly<{ label: string; tone: 'good' | 'warn' | 'muted' }>) {
  return (
    <View className={cn('rounded-full border px-2 py-0.5', BADGE_TONE_CLASS[tone])}>
      <Text className={cn('text-xs font-medium', BADGE_TEXT_CLASS[tone])}>{label}</Text>
    </View>
  );
}

function PrivacyBadges({ offering }: Readonly<{ offering: ModelDetailsOffering }>) {
  const { t } = useTranslation();
  const badges: {
    key: string;
    label: string;
    tone: 'good' | 'warn' | 'muted';
  }[] = [];
  if (offering.noTraining) {
    badges.push({
      key: 'no-training',
      label: t('organizationModelAccess.modelDetails.noTraining'),
      tone: 'good',
    });
  }
  if (offering.zdr) {
    badges.push({
      key: 'zdr',
      label: offering.safetyRetention
        ? t('organizationModelAccess.modelDetails.safetyOnly')
        : t('organizationModelAccess.modelDetails.zdr'),
      tone: offering.safetyRetention ? 'warn' : 'good',
    });
  }
  if (badges.length === 0) {
    badges.push({
      key: 'unknown',
      label: t('organizationModelAccess.modelDetails.privacyUnknown'),
      tone: 'muted',
    });
  }
  return (
    <View className="flex-row flex-wrap items-center gap-1.5">
      {badges.map(badge => (
        <Badge key={badge.key} label={badge.label} tone={badge.tone} />
      ))}
    </View>
  );
}

function OfferingCard({
  offering,
  enabled,
  controlsDisabled,
  onEnabledChange,
}: Readonly<{
  offering: ModelDetailsOffering;
  enabled: boolean;
  controlsDisabled: boolean;
  onEnabledChange: (next: boolean) => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const regions =
    offering.inferenceRegions.length === 0
      ? t('organizationModelAccess.modelDetails.regionsNone')
      : offering.inferenceRegions.map(region => t(regionKey(region))).join(', ');
  return (
    <Card>
      <View className="flex-row items-center justify-between gap-3">
        <Text className="min-w-0 flex-1 text-sm font-medium" numberOfLines={2}>
          {offering.providerDisplayName}
        </Text>
        <Switch
          value={enabled}
          disabled={controlsDisabled}
          onValueChange={onEnabledChange}
          accessibilityLabel={t('organizationModelAccess.modelDetails.providerEnabled', {
            provider: offering.providerDisplayName,
          })}
        />
      </View>
      <View className="flex-row flex-wrap items-center gap-1.5">
        <PrivacyBadges offering={offering} />
        {offering.openRouterRequired ? (
          <View className="flex-row items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5">
            <Globe size={12} color={colors.mutedForeground} />
            <Text className="text-xs font-medium">
              {t('organizationModelAccess.modelDetails.openRouterRequired')}
            </Text>
          </View>
        ) : null}
        {offering.byokOnly ? (
          <View className="flex-row items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5">
            <KeyRound size={12} color={colors.mutedForeground} />
            <Text className="text-xs font-medium">
              {t('organizationModelAccess.modelDetails.byokRequired')}
            </Text>
          </View>
        ) : null}
      </View>
      <Text variant="caption">
        {offering.byokOnly
          ? t('organizationModelAccess.modelDetails.billedByProvider')
          : `${t('organizationModelAccess.modelDetails.inputPrice', { price: offering.promptPrice })} · ${t('organizationModelAccess.modelDetails.outputPrice', { price: offering.completionPrice })}`}
      </Text>
      <Text variant="caption">
        {t('organizationModelAccess.modelDetails.regionsValue', { regions })}
      </Text>
    </Card>
  );
}

/** Presentational model-details sheet, also used by the design-gate fixture. */
export function ModelDetailsSheetView({
  visible,
  model,
  phase,
  details,
  modelAllowed,
  enabledProviderSlugs,
  controlsDisabled,
  onModelAllowedChange,
  onProviderEnabledChange,
  onRetry,
  onClose,
}: ModelDetailsSheetViewProps) {
  const { t } = useTranslation();
  const { height } = useWindowDimensions();
  const bodyMaxHeight = Math.round(height * 0.7);

  let body: ReactNode = null;
  if (phase === 'loading') {
    body = (
      <View className="gap-3">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
        <RowGroup>
          <RowSkeleton lines={2} trailing="switch" />
          <RowSkeleton lines={2} trailing="switch" />
        </RowGroup>
      </View>
    );
  } else if (phase === 'error') {
    body = (
      <QueryError
        placement="top"
        inset="none"
        compact
        title={t('organizationModelAccess.modelDetails.loadError')}
        onRetry={onRetry}
      />
    );
  } else if (phase === 'empty') {
    body = (
      <EmptyState
        placement="top"
        inset="none"
        compact
        icon={PackageSearch}
        title={t('organizationModelAccess.modelDetails.providersEmptyTitle')}
        description={t('organizationModelAccess.modelDetails.providersEmptyDescription')}
      />
    );
  } else {
    body = (
      <>
        <RowGroup>
          <PreferenceRow
            title={t('common.enabled')}
            value={modelAllowed}
            disabled={controlsDisabled}
            onValueChange={onModelAllowedChange}
          />
        </RowGroup>
        {details.metadata === null ? null : (
          <View className="gap-3">
            {details.metadata.description.trim() === '' ? null : (
              <MarkdownText value={details.metadata.description} />
            )}
            <RowGroup>
              <KvRow
                label={t('organizationModelAccess.modelDetails.contextLength')}
                value={
                  details.metadata.contextLength === null
                    ? t('organizationModelAccess.modelDetails.notProvided')
                    : formatNumber(details.metadata.contextLength, i18n.language)
                }
                valueFace="numeric"
              />
              <KvRow
                label={t('organizationModelAccess.modelDetails.author')}
                value={
                  details.metadata.author.trim() === ''
                    ? t('organizationModelAccess.modelDetails.notProvided')
                    : details.metadata.author
                }
                valueFace="text"
              />
              <KvRow
                label={t('organizationModelAccess.modelDetails.inputModalities')}
                value={
                  details.metadata.inputModalities.length === 0
                    ? t('organizationModelAccess.modelDetails.notProvided')
                    : details.metadata.inputModalities.join(', ')
                }
                valueFace="text"
              />
              <KvRow
                label={t('organizationModelAccess.modelDetails.outputModalities')}
                value={
                  details.metadata.outputModalities.length === 0
                    ? t('organizationModelAccess.modelDetails.notProvided')
                    : details.metadata.outputModalities.join(', ')
                }
                valueFace="text"
              />
            </RowGroup>
          </View>
        )}
        <View className="gap-1.5">
          <Text variant="heading">
            {t('organizationModelAccess.modelDetails.dataPrivacyTitle')}
          </Text>
          <Text variant="caption">{t('organizationModelAccess.modelDetails.privacyLegend')}</Text>
        </View>
        <View className="gap-2">
          <Text variant="heading">{t('organizationModelAccess.modelDetails.providersTitle')}</Text>
          {details.offerings.map(offering => (
            <OfferingCard
              key={offering.providerSlug}
              offering={offering}
              enabled={enabledProviderSlugs.has(offering.providerSlug)}
              controlsDisabled={controlsDisabled}
              onEnabledChange={next => {
                onProviderEnabledChange(offering.providerSlug, next);
              }}
            />
          ))}
        </View>
      </>
    );
  }

  return (
    <Sheet visible={visible} onClose={onClose} dismissGestures={false}>
      <SheetHeader
        title={
          model.name.trim() === '' ? t('organizationModelAccess.modelDetails.title') : model.name
        }
        eyebrow={model.name === model.id ? undefined : model.id}
        variant="close"
        onDone={onClose}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <ScrollView
        style={{ maxHeight: bodyMaxHeight }}
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {body}
      </ScrollView>
      <ScreenFooter edge="hairline" className="bg-card">
        <Button onPress={onClose}>
          <Text>{t('common.done')}</Text>
        </Button>
      </ScreenFooter>
    </Sheet>
  );
}

type ModelDetailsSheetProps = Readonly<{
  visible: boolean;
  model: ModelDetailsSheetModel;
  draft: ModelAccessDraft;
  onChange: (next: ModelAccessDraft) => void;
  canEdit: boolean;
  providerRowsIncomplete: boolean;
  availableModels: readonly AvailableModel[];
  onClose: () => void;
}>;

/** Connected model-details sheet with draft-bound model and provider switches. */
export function ModelDetailsSheet({
  visible,
  model,
  draft,
  onChange,
  canEdit,
  providerRowsIncomplete,
  availableModels,
  onClose,
}: ModelDetailsSheetProps) {
  const query = useModelProviderDetails(visible);
  const details = useMemo(
    () =>
      projectModelDetails({
        modelId: model.id,
        providerDetails: query.data,
        availableModels,
      }),
    [availableModels, model.id, query.data]
  );
  let phase: ModelDetailsPhase = 'ready';
  if (query.isPending) {
    phase = 'loading';
  } else if (query.isError && query.data == null) {
    phase = 'error';
  } else if (details.offerings.length === 0) {
    phase = 'empty';
  }
  const exempt = model.exempt === true;
  const controlsDisabled = !canEdit || exempt || providerRowsIncomplete;
  const modelAllowed = exempt || draft.modelAllowList.includes(model.id);
  const enabledProviderSlugs = useMemo(
    () => new Set(draft.providerAllowList),
    [draft.providerAllowList]
  );

  return (
    <ModelDetailsSheetView
      visible={visible}
      model={model}
      phase={phase}
      details={details}
      modelAllowed={modelAllowed}
      enabledProviderSlugs={enabledProviderSlugs}
      controlsDisabled={controlsDisabled}
      onModelAllowedChange={next => {
        if (!controlsDisabled) {
          onChange(toggleModel(draft, model.id, next));
        }
      }}
      onProviderEnabledChange={(providerSlug, next) => {
        if (!controlsDisabled) {
          onChange(toggleProvider(draft, providerSlug, next));
        }
      }}
      onRetry={() => {
        void query.refetch();
      }}
      onClose={onClose}
    />
  );
}
