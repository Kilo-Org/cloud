import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { type TFunction } from 'i18next';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateBidiText } from '@/lib/bidi';
import { formatClockTime, formatNumber, formatPrefixedUsd, UNMEASURED_VALUE } from '@/lib/format';
import { type OrgEnkryptUsageEntry } from '@/lib/hooks/use-org-billing-queries';
import { cn, parseTimestamp } from '@/lib/utils';

type EnkryptOutcome = OrgEnkryptUsageEntry['outcome'];
type EnkryptGuardrail = OrgEnkryptUsageEntry['guardrail'];
type EnkryptDetector = OrgEnkryptUsageEntry['fired_detectors'][number];

export const ENKRYPT_OUTCOME_VALUES = [
  'allowed',
  'flagged',
  'blocked',
  'error',
] as const satisfies readonly EnkryptOutcome[];

export const ENKRYPT_GUARDRAIL_VALUES = [
  'input',
  'output',
] as const satisfies readonly EnkryptGuardrail[];

export const OUTCOME_LABEL_KEYS = {
  allowed: 'organization.auditLog.detail.dataCollection.allowed',
  flagged: 'organization.requestLogs.guardrails.outcomes.flagged',
  blocked: 'organization.auditLog.detail.dataCollection.denied',
  error: 'organization.requestLogs.guardrails.outcomes.error',
} as const satisfies Record<EnkryptOutcome, string>;

export const GUARDRAIL_LABEL_KEYS = {
  input: 'agentChat.messageDetails.input',
  output: 'agentChat.messageDetails.output',
} as const satisfies Record<EnkryptGuardrail, string>;

const DETECTOR_LABEL_KEYS = {
  injection_attack: 'organizationGuardrails.detector.promptInjection.label',
  pii: 'organizationGuardrails.detector.pii.label',
  keyword_detector: 'organization.requestLogs.guardrails.detectors.keywordDetector',
  topic_detector: 'organization.requestLogs.guardrails.detectors.topicDetector',
  policy_violation: 'organization.requestLogs.guardrails.detectors.policyViolation',
  toxicity: 'organization.requestLogs.guardrails.detectors.toxicity',
  nsfw: 'organization.requestLogs.guardrails.detectors.nsfw',
  bias: 'organization.requestLogs.guardrails.detectors.bias',
  sponge_attack: 'organization.requestLogs.guardrails.detectors.spongeAttack',
} as const satisfies Record<EnkryptDetector, string>;

const OUTCOME_TONE_CLASSES = {
  allowed: {
    badge: 'border-good-tile-border bg-good-tile-bg',
    text: 'text-good',
  },
  flagged: {
    badge: 'border-info-tile-border bg-info-tile-bg',
    text: 'text-info',
  },
  blocked: {
    badge: 'border-danger-tile-border bg-danger-tile-bg',
    text: 'text-destructive',
  },
  error: {
    badge: 'border-warn-tile-border bg-warn-tile-bg',
    text: 'text-warn',
  },
} as const satisfies Record<EnkryptOutcome, { badge: string; text: string }>;

function formatLatency(t: TFunction, latencyMs: number | null, locale: string): string {
  if (latencyMs === null) {
    return UNMEASURED_VALUE;
  }
  if (latencyMs < 1000) {
    return t('organization.requestLogs.guardrails.latencyMs', {
      value: formatNumber(Math.round(latencyMs), locale),
    });
  }
  return t('organization.requestLogs.guardrails.latencySeconds', {
    value: formatNumber(latencyMs / 1000, locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }),
  });
}

/**
 * One AI guardrail call: the requested model, charged cost, user, outcome,
 * direction and fired detectors, the isolated scan time and latency, and the
 * optional session identifier.
 */
export const EnkryptUsageRow = memo(function EnkryptUsageRow({
  entry,
}: Readonly<{ entry: OrgEnkryptUsageEntry }>) {
  const { t } = useTranslation();
  const locale = i18n.language;
  const created = parseTimestamp(entry.created_at);
  const time = Number.isNaN(created.getTime())
    ? UNMEASURED_VALUE
    : formatClockTime(created, locale);
  const cost = formatPrefixedUsd(fromMicrodollars(entry.charged_microdollars), locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
  const userName =
    [entry.user.name, entry.user.email, entry.user.id].find(Boolean) ?? UNMEASURED_VALUE;
  const detectors =
    entry.fired_detectors.length > 0
      ? entry.fired_detectors.map(detector => t(DETECTOR_LABEL_KEYS[detector])).join(', ')
      : UNMEASURED_VALUE;
  const outcomeTone = OUTCOME_TONE_CLASSES[entry.outcome];
  const latency = formatLatency(t, entry.latency_ms, locale);

  return (
    <Card className="mx-4">
      <View className="flex-row items-baseline gap-3">
        <Text variant="mono" className="flex-1" numberOfLines={1}>
          {entry.requested_model ?? UNMEASURED_VALUE}
        </Text>
        <Text className="shrink-0 text-sm font-medium tabular-nums text-foreground">{cost}</Text>
      </View>
      <View className="flex-row items-center gap-2">
        <Text variant="caption" className="flex-1" numberOfLines={1}>
          {userName}
        </Text>
        <View
          className={cn('shrink-0 rounded-full border px-2 py-0.5', outcomeTone.badge)}
          accessibilityLabel={t(OUTCOME_LABEL_KEYS[entry.outcome])}
        >
          <Text variant="caption" className={cn('font-medium', outcomeTone.text)}>
            {t(OUTCOME_LABEL_KEYS[entry.outcome])}
          </Text>
        </View>
      </View>
      <View className="flex-row items-center gap-2">
        <Text variant="caption" className="shrink-0 font-medium text-foreground">
          {t(GUARDRAIL_LABEL_KEYS[entry.guardrail])}
        </Text>
        <Text variant="caption" className="flex-1" numberOfLines={1}>
          {detectors}
        </Text>
      </View>
      <View className="flex-row items-center gap-2">
        <Text variant="caption" className="flex-1 tabular-nums" numberOfLines={1}>
          {`${isolateBidiText(time)} · ${latency}`}
        </Text>
      </View>
      {entry.session_id ? (
        <Text variant="mono" numberOfLines={1}>
          {entry.session_id}
        </Text>
      ) : null}
    </Card>
  );
});
