import {
  isValidDayCount,
  SECURITY_SEVERITIES,
  type SecuritySeverity,
} from '@kilocode/app-shared/security-agent';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { SECURITY_SEVERITY_LABEL_KEYS } from '@/components/security-agent/finding-label-keys';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { formatNumber, parseLocalizedNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

/** One severity's deadline copy: its label, the sentence that explains it, and its field. */
const SLA_ROW_COPY = {
  critical: {
    labelKey: SECURITY_SEVERITY_LABEL_KEYS.critical,
    descriptionKey: 'securityAgent.sla.criticalDescription',
  },
  high: {
    labelKey: SECURITY_SEVERITY_LABEL_KEYS.high,
    descriptionKey: 'securityAgent.sla.highDescription',
  },
  medium: {
    labelKey: SECURITY_SEVERITY_LABEL_KEYS.medium,
    descriptionKey: 'securityAgent.sla.mediumDescription',
  },
  low: {
    labelKey: SECURITY_SEVERITY_LABEL_KEYS.low,
    descriptionKey: 'securityAgent.sla.lowDescription',
  },
} as const satisfies Record<SecuritySeverity, { labelKey: string; descriptionKey: string }>;

/** The severities SLA tracks a remediation deadline for, in canonical screen order. */
export const SLA_ROWS = SECURITY_SEVERITIES.map(key => ({
  key,
  labelKey: SLA_ROW_COPY[key].labelKey,
  descriptionKey: SLA_ROW_COPY[key].descriptionKey,
}));

// Uncontrolled numeric TextInput — never pass `value` back on iOS (see
// apps/mobile/AGENTS.md). The ref holds the raw typed text; `days` holds
// the parsed number (or NaN while invalid) purely to drive dirty/validity.
export function SlaDayRow({
  label,
  description,
  initialValue,
  disabled,
  onChangeValue,
}: Readonly<{
  label: string;
  description: string;
  initialValue: number;
  disabled: boolean;
  onChangeValue: (value: number) => void;
}>) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const rawRef = useRef(formatNumber(initialValue, i18n.language, { useGrouping: false }));
  const [days, setDays] = useState(initialValue);

  return (
    <View className={cn(ROW_TARGET_CLASS, 'flex-row items-center justify-between gap-3 px-4 py-3')}>
      <View className="min-w-0 flex-1">
        <Text className={cn('text-sm font-medium', disabled && 'text-muted-foreground')}>
          {label}
        </Text>
        <Text variant="muted" className="mt-0.5 text-xs">
          {description}
        </Text>
        {!isValidDayCount(days) && (
          <Text className="mt-1 text-xs text-destructive">
            {t('securityAgent.sla.invalidDayCount')}
          </Text>
        )}
      </View>
      <Input
        accessibilityLabel={t('securityAgent.sla.remediationDeadlineA11y', { label })}
        accessibilityHint={
          isValidDayCount(days) ? undefined : t('securityAgent.sla.enterWholeNumber')
        }
        className={cn(
          'w-16 rounded-md border border-input bg-background pl-2 pr-2 text-sm text-foreground',
          // The field's own read-only cue, as `FormField` paints it: the muted
          // title above says the row is off, and the box dims with it.
          disabled && 'opacity-50'
        )}
        textAlign="center"
        editable={!disabled}
        accessibilityState={{ disabled }}
        keyboardType="number-pad"
        defaultValue={rawRef.current}
        placeholderTextColor={colors.mutedForeground}
        onChangeText={text => {
          rawRef.current = text;
          const value = parseLocalizedNumber(text, i18n.language);
          const parsed = value !== null && Number.isInteger(value) ? value : Number.NaN;
          setDays(parsed);
          onChangeValue(parsed);
        }}
      />
    </View>
  );
}
