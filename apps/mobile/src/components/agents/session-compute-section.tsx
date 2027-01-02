import {
  CLOUD_AGENT_CONTAINER_SKUS,
  computeHourlyUsdFromCentsPerSecond,
  isComputeRunActive,
  SANDBOX_DESCRIPTOR_BY_COMPUTE_INSTANCE,
  type SandboxComputeInstance,
} from '@kilocode/app-shared/cloud-agent';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import {
  formatClockTime,
  formatDate,
  formatDuration,
  formatPrefixedMoney,
  formatPrefixedUsd,
} from '@/lib/format';
import { useComputeRates } from '@/lib/hooks/use-session-compute';
import {
  type SessionComputeCharges,
  type SessionComputeRate,
  type SessionComputeRun,
} from '@/lib/session-compute-total';
import { parseTimestamp } from '@/lib/utils';

import { formatSessionTotalCost } from './session-list-helpers';

type SessionComputeSectionProps = {
  /** The recorded compute charges, or undefined while the read is unsettled. */
  charges: SessionComputeCharges | undefined;
  /** Whether that read failed in a way a retry can fix. */
  isError: boolean;
  onRetry: () => void;
};

/** One amount in the sheet's 4-decimal precision, never an empty cell. */
function formatComputeAmount(microdollars: number): string {
  return (
    formatSessionTotalCost(microdollars) ??
    isolateLtrBidiText(
      formatPrefixedUsd(microdollars / 1_000_000, i18n.language, {
        minimumFractionDigits: 4,
        maximumFractionDigits: 4,
      })
    )
  );
}

/**
 * A per-hour rate as one left-to-right phrase. In right-to-left copy the
 * currency, slash and hour unit otherwise reorder and the amount can split
 * across lines. The slash is neutral between the amount and a right-to-left
 * unit, so it would join the unit's run and drift to its other side; a
 * left-to-right mark after it keeps the slash beside the amount while the unit
 * still reads in its own direction.
 */
function formatPerHourRate(hourlyUsd: number): string {
  const phrase = i18n.t('cloudAgent.compute.perHour', {
    rate: formatPrefixedMoney(hourlyUsd, i18n.language),
  });
  return isolateLtrBidiText(phrase.replaceAll('/', '/\u200E'));
}

/** The hour rate a charged run was billed at, from its per-second rate. */
function formatRunRate(rateCentsPerSecond: number): string {
  return formatPerHourRate(computeHourlyUsdFromCentsPerSecond(rateCentsPerSecond));
}

/**
 * A run's time and rate, in the one line under its clock times. A run that just
 * opened has recorded no time yet, and `formatDuration` writes nothing for zero,
 * so the duration and its separator are omitted instead of leaving the row with
 * a `×` and no measured value in front of it.
 */
function formatRunMeasure(seconds: number, rateCentsPerSecond: number, locale: string): string {
  const duration = formatDuration(seconds, locale);
  const rate = formatRunRate(rateCentsPerSecond);
  return duration.length === 0 ? rate : `${duration} × ${rate}`;
}

const COMPUTE_INSTANCE_BY_SKU: Readonly<Partial<Record<string, SandboxComputeInstance>>> =
  Object.fromEntries(
    Object.entries(CLOUD_AGENT_CONTAINER_SKUS).map(([instance, skuId]) => [skuId, instance])
  ) as Readonly<Partial<Record<string, SandboxComputeInstance>>>;

/**
 * The sandbox size a saved rate belongs to. The shared SKU table maps the
 * catalogue row onto its compute instance, and the shared descriptor contract
 * supplies the canonical label. Existing localized copy still wins when a
 * translation key matches that label.
 */
function rateLabel(rate: SessionComputeRate): string | null {
  const instance = COMPUTE_INSTANCE_BY_SKU[rate.skuId];
  if (instance === undefined) {
    return null;
  }
  const descriptor = SANDBOX_DESCRIPTOR_BY_COMPUTE_INSTANCE[instance];
  switch (descriptor.label) {
    case 'Medium': {
      return i18n.exists('cloudAgent.compute.mediumSandbox')
        ? i18n.t('cloudAgent.compute.mediumSandbox')
        : descriptor.label;
    }
    case 'Large': {
      return i18n.exists('cloudAgent.compute.largeSandbox')
        ? i18n.t('cloudAgent.compute.largeSandbox')
        : descriptor.label;
    }
    default: {
      return descriptor.label;
    }
  }
}

/**
 * The session's sandbox usage: what it cost, the runs charged for it, and the
 * rates a new sandbox is billed at. This block breaks down the compute half of
 * the total beside the model cost it is added to; the sheet paints that total,
 * and a total that includes a shared workspace's sandbox carries the note that
 * says so, exactly as the web session information dialog labels its Compute row.
 *
 * A session with no reachable compute scope (an old session id, or one billed
 * to another payer) is denied by the router: the block stays absent instead of
 * claiming the session cost nothing.
 */
export function SessionComputeSection({
  charges,
  isError,
  onRetry,
}: Readonly<SessionComputeSectionProps>) {
  // Only the catalogue that settles the block's rates, read once per sheet.
  const rates = useComputeRates({ enabled: charges !== undefined });
  return (
    <SessionComputeSectionView
      charges={charges}
      isError={isError}
      onRetry={onRetry}
      rates={rates.data}
    />
  );
}

type SessionComputeSectionViewProps = Readonly<{
  charges: SessionComputeCharges | undefined;
  isError: boolean;
  onRetry: () => void;
  rates: readonly SessionComputeRate[] | undefined;
}>;

/**
 * The session compute block for fixed charges and rates. The connected section
 * owns the query; the fixture renders this view with fixed answers for each
 * state.
 */
export function SessionComputeSectionView({
  charges,
  isError,
  onRetry,
  rates,
}: SessionComputeSectionViewProps) {
  const { t } = useTranslation();

  if (charges === undefined) {
    if (!isError) {
      return null;
    }
    return (
      <View className="mt-2 gap-2 border-t-[0.5px] border-hair-soft pt-3">
        <View className="flex-row items-center justify-between gap-3">
          <Text className="text-sm font-semibold text-foreground">
            {t('cloudAgent.compute.title')}
          </Text>
          <Text className="text-sm text-muted-foreground">
            {t('agentChat.modelSelector.unavailable')}
          </Text>
        </View>
        <View className="flex-row items-center justify-between gap-3">
          <Text className="text-xs text-muted-foreground">
            {t('cloudAgent.compute.loadFailed')}
          </Text>
          <Pressable
            onPress={onRetry}
            accessibilityRole="button"
            accessibilityLabel={t('common.retry')}
            hitSlop={8}
            className="min-h-9 min-w-7 items-center justify-center active:opacity-70"
            testID="session-compute-retry"
          >
            <Text className="text-sm font-medium text-primary">{t('common.retry')}</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  // A rate the catalogue no longer accepts new usage for is not a rate a new
  // sandbox can be billed at, so the block only names the ones it can offer
  // that also map onto a shared sandbox descriptor.
  const availableRates = (rates ?? [])
    .filter(
      (rate): rate is SessionComputeRate & { hourlyUsd: number } =>
        rate.available && rate.hourlyUsd !== null && rate.hourlyUsd > 0
    )
    .flatMap(rate => {
      const label = rateLabel(rate);
      return label === null ? [] : [{ rate, label }];
    });

  return (
    <View
      className="mt-2 gap-2 border-t-[0.5px] border-hair-soft pt-3"
      testID="session-compute-section"
    >
      <View className="flex-row items-center justify-between gap-3">
        <Text className="text-sm font-semibold text-foreground">
          {t('cloudAgent.compute.title')}
        </Text>
        <Text className="text-sm font-semibold text-foreground tabular-nums">
          {formatComputeAmount(charges.amountMicrodollars)}
        </Text>
      </View>

      {charges.runs.length === 0 ? (
        <Text className="text-xs text-muted-foreground">
          {charges.hasUnchargedUsage
            ? t('cloudAgent.compute.noCharge')
            : t('cloudAgent.compute.noUsage')}
        </Text>
      ) : (
        <View className="gap-2">
          {charges.hasUnchargedUsage ? (
            <Text className="text-xs text-muted-foreground">
              {t('cloudAgent.compute.additionalUncharged')}
            </Text>
          ) : null}
          {charges.runs.map((run, index) => (
            <ComputeRunRow key={`${run.startedAt}-${index}`} run={run} />
          ))}
          {charges.earlierRuns ? (
            <View className="flex-row items-baseline justify-between gap-3">
              <View className="min-w-0 flex-1">
                <Text className="text-xs text-foreground">
                  {t('cloudAgent.compute.earlierActivity')}
                </Text>
                <Text className="text-xs text-muted-foreground">
                  {formatDuration(charges.earlierRuns.seconds, i18n.language)}
                </Text>
              </View>
              <Text className="text-xs text-foreground tabular-nums">
                {formatComputeAmount(charges.earlierRuns.amountMicrodollars)}
              </Text>
            </View>
          ) : null}
        </View>
      )}

      {availableRates.length > 0 ? (
        <View className="mt-1 gap-1">
          <Text className="text-xs text-muted-foreground">
            {t('cloudAgent.compute.currentRates')}
          </Text>
          {availableRates.map(({ rate, label }) => (
            <View key={rate.skuId} className="flex-row items-center justify-between gap-3">
              <Text className="min-w-0 flex-1 text-xs text-foreground" numberOfLines={1}>
                {label}
              </Text>
              <Text className="shrink-0 text-xs text-foreground tabular-nums">
                {formatPerHourRate(rate.hourlyUsd)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function ComputeRunRow({ run }: Readonly<{ run: SessionComputeRun }>) {
  const locale = i18n.language;
  const start = parseTimestamp(run.startedAt);
  const startValid = Number.isFinite(start.getTime());
  const stopped = isComputeRunActive(run) ? null : parseTimestamp(run.stoppedAt);
  const end =
    stopped === null || !Number.isFinite(stopped.getTime())
      ? i18n.t('cloudAgent.compute.now')
      : formatClockTime(stopped, locale);
  const today = formatDate(new Date(), locale, { dateStyle: 'short' });
  const startDay = startValid ? formatDate(start, locale, { dateStyle: 'short' }) : '';
  let startLabel = '';
  if (startValid) {
    startLabel =
      startDay === today
        ? formatClockTime(start, locale)
        : `${formatDate(start, locale, { month: 'short', day: 'numeric' })} ${formatClockTime(start, locale)}`;
  }

  return (
    <View className="flex-row items-baseline justify-between gap-3">
      <View className="min-w-0 flex-1">
        <Text className="text-xs text-foreground" numberOfLines={1}>
          {startLabel} – {end}
        </Text>
        <Text className="text-xs text-muted-foreground" numberOfLines={1}>
          {formatRunMeasure(run.seconds, run.rateCentsPerSecond, locale)}
        </Text>
      </View>
      <Text className="text-xs text-foreground tabular-nums">
        {formatComputeAmount(run.amountMicrodollars)}
      </Text>
    </View>
  );
}
