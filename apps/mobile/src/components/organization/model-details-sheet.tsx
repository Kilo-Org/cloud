/* eslint-disable max-lines -- the sheet owns its four states and the provider offering row beside the body helper */
import { type ReactNode, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, ScrollView, StatusBar, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { Info } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Sheet } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatNumber, UNMEASURED_VALUE } from '@/lib/format';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { type AvailableModel, type ModelRow } from '@/lib/organization/model-access';
import {
  buildModelDetails,
  type ModelDetails,
  type ModelDetailsOffering,
  type ModelsByProviderResult,
} from '@/lib/organization/model-details';
import { useDetailScreenBottomPadding } from '@/lib/screen-insets';
import { cn } from '@/lib/utils';

/** The drag handle (~48dp on Material3) plus `SheetHeader` (~80dp) with headroom. */
const DETAILS_HEADER_ALLOWANCE = 148;
/** The smallest useful scrolling viewport on a very short window. */
const MIN_DETAILS_BODY_HEIGHT = 220;
/** The gap kept between the sheet top edge and the top safe area on a short window. */
const DETAILS_TOP_GAP = 16;

const REGION_KEYS = {
  us: 'organizationModelAccess.region.us',
  eu: 'organizationModelAccess.region.eu',
  au: 'organizationModelAccess.region.au',
  jp: 'organizationModelAccess.region.jp',
} as const satisfies Record<ModelDetailsOffering['inferenceRegions'][number], string>;

type TagTone = 'good' | 'warn' | 'info';

const TAG_TONE_CLASS = {
  good: { tile: 'border-good-tile-border bg-good-tile-bg', text: 'text-good' },
  warn: { tile: 'border-warn-tile-border bg-warn-tile-bg', text: 'text-warn' },
  info: { tile: 'border-info-tile-border bg-info-tile-bg', text: 'text-info' },
} as const satisfies Record<TagTone, { tile: string; text: string }>;

function Tag({ label, tone }: Readonly<{ label: string; tone: TagTone }>) {
  const classes = TAG_TONE_CLASS[tone];
  return (
    <View className={cn('rounded-full border px-2 py-0.5', classes.tile)}>
      <Text className={cn('text-xs font-medium', classes.text)}>{label}</Text>
    </View>
  );
}

function ProviderOfferingRow({
  offering,
  enabled,
  disabled,
  showGatewayAvailability,
  onToggleProvider,
}: Readonly<{
  offering: ModelDetailsOffering;
  enabled: boolean;
  disabled: boolean;
  showGatewayAvailability: boolean;
  onToggleProvider: (providerSlug: string, nextEnabled: boolean) => void;
}>) {
  const { t } = useTranslation();
  const tags: { key: string; label: string; tone: TagTone }[] = [];
  if (offering.noTraining && !offering.zdr) {
    tags.push({
      key: 'noTraining',
      label: t('organizationModelAccess.modelDetails.noTraining'),
      tone: 'good',
    });
  }
  if (offering.zdr && offering.safetyRetention) {
    tags.push({
      key: 'safetyOnly',
      label: t('organizationModelAccess.modelDetails.safetyOnly'),
      tone: 'warn',
    });
  } else if (offering.zdr) {
    tags.push({
      key: 'zdr',
      label: t('organizationModelAccess.modelDetails.zdr'),
      tone: 'good',
    });
  }
  if (showGatewayAvailability && offering.openRouterRequired) {
    tags.push({
      key: 'openRouterRequired',
      label: t('organizationModelAccess.modelDetails.openRouterRequired'),
      tone: 'info',
    });
  }
  if (offering.byokOnly) {
    tags.push({
      key: 'byokRequired',
      label: t('organizationModelAccess.modelDetails.byokRequired'),
      tone: 'info',
    });
  }
  const pricingText = offering.byokOnly
    ? t('organizationModelAccess.modelDetails.billedByProvider')
    : t('organizationModelAccess.modelDetails.pricing', {
        // Isolate each price token so RTL layouts keep the leading currency symbol and slash intact.
        promptPrice: isolateLtrBidiText(offering.promptPrice),
        completionPrice: isolateLtrBidiText(offering.completionPrice),
      });
  const regionLabels =
    showGatewayAvailability && offering.inferenceRegions.length > 0
      ? offering.inferenceRegions.map(region => t(REGION_KEYS[region]))
      : [];

  return (
    <RowFrame
      trailing={{
        kind: 'switch',
        value: enabled,
        disabled,
        onValueChange: next => {
          onToggleProvider(offering.providerSlug, next);
        },
        accessibilityLabel: offering.providerDisplayName,
        accessibilityState: { disabled, checked: enabled },
      }}
    >
      <View className="gap-1">
        <Text
          className={cn(
            'text-sm font-medium',
            disabled ? 'text-muted-foreground' : 'text-foreground'
          )}
        >
          {offering.providerDisplayName}
        </Text>
        <Text variant="caption">{pricingText}</Text>
        {tags.length > 0 ? (
          <View className="flex-row flex-wrap gap-1.5">
            {tags.map(tag => (
              <Tag key={tag.key} label={tag.label} tone={tag.tone} />
            ))}
          </View>
        ) : null}
        {regionLabels.length > 0 ? (
          <Text variant="caption">
            {t('organizationModelAccess.modelDetails.regions', {
              regions: regionLabels.join(', '),
            })}
          </Text>
        ) : null}
      </View>
    </RowFrame>
  );
}

function ModelDetailsBody({
  details,
  i18nLanguage,
  maxBodyHeight,
  showGatewayAvailability,
  disabled,
  modelEnabled,
  modelExempt,
  enabledProviderSlugs,
  onToggleModel,
  onToggleProvider,
}: Readonly<{
  details: ModelDetails;
  i18nLanguage: string;
  maxBodyHeight: number;
  showGatewayAvailability: boolean;
  disabled: boolean;
  modelEnabled: boolean;
  modelExempt: boolean;
  enabledProviderSlugs: ReadonlySet<string>;
  onToggleModel: (nextAllowed: boolean) => void;
  onToggleProvider: (providerSlug: string, nextEnabled: boolean) => void;
}>) {
  const { t } = useTranslation();
  const hasMetadata =
    details.contextLength !== null ||
    details.author !== null ||
    details.inputModalities.length > 0 ||
    details.outputModalities.length > 0;
  const isEmpty = details.offerings.length === 0 && details.description === null && !hasMetadata;
  if (isEmpty) {
    return (
      <View className={cn(SCREEN_BODY_CLASS, 'pb-6')}>
        <EmptyState
          placement="top"
          inset="none"
          icon={Info}
          title={t('organizationModelAccess.modelDetails.emptyTitle')}
          description={t('organizationModelAccess.modelDetails.emptyDescription')}
        />
      </View>
    );
  }
  const contextLengthValue =
    details.contextLength === null
      ? UNMEASURED_VALUE
      : formatNumber(details.contextLength, i18nLanguage);
  const metadata = hasMetadata ? (
    <Section label={t('common.details')}>
      <RowGroup>
        <KvRow
          label={t('organizationModelAccess.modelDetails.contextLength')}
          value={contextLengthValue}
          valueFace="numeric"
        />
        <KvRow
          label={t('organizationModelAccess.modelDetails.author')}
          value={details.author ?? UNMEASURED_VALUE}
          valueFace="text"
        />
        <KvRow
          label={t('agentChat.messageDetails.input')}
          value={details.inputModalities.join(', ') || UNMEASURED_VALUE}
          valueFace="text"
        />
        <KvRow
          label={t('agentChat.messageDetails.output')}
          value={details.outputModalities.join(', ') || UNMEASURED_VALUE}
          valueFace="text"
        />
      </RowGroup>
    </Section>
  ) : null;

  return (
    <ScrollView
      className="bg-card"
      style={{ maxHeight: maxBodyHeight }}
      contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}
      showsVerticalScrollIndicator={false}
    >
      <RowGroup>
        <PreferenceRow
          title={t('common.enabled')}
          value={modelEnabled}
          disabled={disabled || modelExempt}
          onValueChange={onToggleModel}
        />
      </RowGroup>
      {details.description === null ? null : (
        <Text className="text-sm text-foreground">{details.description}</Text>
      )}
      {metadata}
      {details.offerings.length === 0 ? null : (
        <Section label={t('organizationModelAccess.tabProviders')}>
          <RowGroup>
            {details.offerings.map(offering => (
              <ProviderOfferingRow
                key={offering.providerSlug}
                offering={offering}
                enabled={enabledProviderSlugs.has(offering.providerSlug)}
                disabled={disabled}
                showGatewayAvailability={showGatewayAvailability}
                onToggleProvider={onToggleProvider}
              />
            ))}
          </RowGroup>
        </Section>
      )}
    </ScrollView>
  );
}

function LoadingBody() {
  return (
    <View className={cn(SCREEN_BODY_CLASS, 'pb-6')}>
      <Skeleton className="h-12 w-full rounded-xl bg-muted-soft" />
      <RowGroup>
        {[0, 1, 2, 3].map(row => (
          <View key={row} className="px-4 py-3">
            <Skeleton className="h-4 w-32 bg-muted-soft" />
          </View>
        ))}
      </RowGroup>
      <Skeleton className="h-24 w-full rounded-xl bg-muted-soft" />
    </View>
  );
}

type ModelDetailsSheetProps = Readonly<{
  model: ModelRow | null;
  availableModels: readonly AvailableModel[];
  providerDetails: ModelsByProviderResult | undefined;
  providerDetailsIsPending: boolean;
  providerDetailsIsError: boolean;
  providerDetailsIsFetching: boolean;
  onRetryProviderDetails: () => void;
  showGatewayAvailability: boolean;
  disabled: boolean;
  modelEnabled: boolean;
  modelExempt: boolean;
  enabledProviderSlugs: ReadonlySet<string>;
  onToggleModel: (nextAllowed: boolean) => void;
  onToggleProvider: (providerSlug: string, nextEnabled: boolean) => void;
  onClose: () => void;
}>;

/**
 * The native model details sheet: the model's enabled toggle, catalog metadata,
 * description and each provider offering with its price, privacy guarantees,
 * route requirements and inference regions. It renders its own loading, empty,
 * error and happy states so the screen's model list never waits on the provider
 * detail query.
 */
export function ModelDetailsSheet({
  model,
  availableModels,
  providerDetails,
  providerDetailsIsPending,
  providerDetailsIsError,
  providerDetailsIsFetching,
  onRetryProviderDetails,
  showGatewayAvailability,
  disabled,
  modelEnabled,
  modelExempt,
  enabledProviderSlugs,
  onToggleModel,
  onToggleProvider,
  onClose,
}: ModelDetailsSheetProps) {
  const { t, i18n } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const topInset =
    Platform.OS === 'android' ? Math.max(insets.top, StatusBar.currentHeight ?? 0) : insets.top;
  const bottomInset = useDetailScreenBottomPadding();
  const maxBodyHeight = Math.max(
    MIN_DETAILS_BODY_HEIGHT,
    windowHeight - topInset - bottomInset - DETAILS_HEADER_ALLOWANCE - DETAILS_TOP_GAP
  );
  const details = useMemo(
    () => (model === null ? null : buildModelDetails({ model, availableModels, providerDetails })),
    [availableModels, model, providerDetails]
  );
  if (model === null || details === null) {
    return null;
  }

  const isLoading = providerDetails === undefined && providerDetailsIsPending;
  const isError = providerDetails === undefined && providerDetailsIsError;

  let body: ReactNode = null;
  if (isLoading) {
    body = <LoadingBody />;
  } else if (isError) {
    body = (
      <View className={cn(SCREEN_BODY_CLASS, 'pb-6')}>
        <QueryError
          placement="top"
          inset="none"
          message={t('organizationModelAccess.modelDetails.loadError')}
          onRetry={onRetryProviderDetails}
          isRetrying={providerDetailsIsFetching}
        />
      </View>
    );
  } else {
    body = (
      <ModelDetailsBody
        details={details}
        i18nLanguage={i18n.language}
        maxBodyHeight={maxBodyHeight}
        showGatewayAvailability={showGatewayAvailability}
        disabled={disabled}
        modelEnabled={modelEnabled}
        modelExempt={modelExempt}
        enabledProviderSlugs={enabledProviderSlugs}
        onToggleModel={onToggleModel}
        onToggleProvider={onToggleProvider}
      />
    );
  }

  return (
    <Sheet visible onClose={onClose} dismissGestures={false}>
      <SheetHeader
        title={model.name}
        eyebrow={model.id}
        variant="close"
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
        onDone={onClose}
      />
      <View className="bg-card" style={{ paddingBottom: bottomInset }}>
        {body}
      </View>
    </Sheet>
  );
}
