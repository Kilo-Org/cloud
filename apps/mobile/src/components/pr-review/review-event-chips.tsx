// Horizontal event chips for the review-submit sheet. A vertical PillGroup
// is too tall for the half-detent, so these render as a wrapping row.

import { type ProviderReviewEvent } from '@kilocode/app-shared/provider-review';
import { selectionHaptic } from '@/lib/haptics';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { RadioGroup, radioItemA11y } from '@/components/ui/radio-group';
import { Text } from '@/components/ui/text';
import { COMPACT_H11_HIT_SLOP_DP } from '@/lib/a11y/tap-target';
import { type ReviewEvent } from '@/lib/pr-review/build-submit-review-input';
import { cn } from '@/lib/utils';

const PROVIDER_EVENT_OPTIONS = {
  approve: { value: 'APPROVE', labelKey: 'common.approve' },
  request_changes: { value: 'REQUEST_CHANGES', labelKey: 'prReview.eventChips.requestChanges' },
  comment: { value: 'COMMENT', labelKey: 'prReview.eventChips.comment' },
} as const satisfies Record<ProviderReviewEvent, { value: ReviewEvent; labelKey: string }>;

const EVENT_OPTIONS = [
  PROVIDER_EVENT_OPTIONS.comment,
  PROVIDER_EVENT_OPTIONS.request_changes,
  PROVIDER_EVENT_OPTIONS.approve,
] as const;

export function ReviewEventChips(props: {
  value: ReviewEvent;
  disabled: boolean;
  onChange: (next: ReviewEvent) => void;
  events?: readonly ProviderReviewEvent[];
}) {
  const { t } = useTranslation();
  return (
    <View className="gap-1.5">
      <Text variant="eyebrow">{t('prReview.eventChips.label')}</Text>
      <RadioGroup label={t('prReview.eventChips.label')} className="flex-row flex-wrap gap-2">
        {(props.events
          ? props.events.map(providerEvent => PROVIDER_EVENT_OPTIONS[providerEvent])
          : EVENT_OPTIONS
        ).map(option => {
          const active = props.value === option.value;
          return (
            <Pressable
              key={option.value}
              disabled={props.disabled}
              hitSlop={COMPACT_H11_HIT_SLOP_DP}
              onPress={() => {
                selectionHaptic();
                props.onChange(option.value);
              }}
              {...radioItemA11y({
                label: t(option.labelKey),
                checked: active,
                disabled: props.disabled,
              })}
              className={cn(
                'min-h-11 items-center justify-center rounded-full border px-4 py-2 active:opacity-70',
                active ? 'border-primary bg-primary' : 'bg-secondary',
                !active && (props.disabled ? 'border-hair-soft' : 'border-border')
              )}
            >
              <Text
                className={cn(
                  'text-sm font-medium',
                  active ? 'text-primary-foreground' : 'text-foreground',
                  !active && props.disabled && 'text-muted-foreground'
                )}
              >
                {t(option.labelKey)}
              </Text>
            </Pressable>
          );
        })}
      </RadioGroup>
    </View>
  );
}
