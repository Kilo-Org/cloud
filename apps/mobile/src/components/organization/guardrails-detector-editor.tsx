import { isValidElement, type ReactNode } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { FilterChip } from '@/components/ui/filter-chip';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Text } from '@/components/ui/text';
import {
  type DetectorChoice,
  PII_GROUPS,
  type PiiGroup,
} from '@/lib/organization/guardrails-draft';

const PII_GROUP_LABELS = {
  api_key: 'organizationGuardrails.pii.apiKeys',
  credentials: 'organizationGuardrails.pii.secrets.label',
  personal_info: 'organizationGuardrails.pii.personalData.label',
  contact_info: 'organizationGuardrails.pii.contactInformation',
} as const satisfies Record<PiiGroup, string>;

/**
 * Whether the children hold anything to paint. A caller that passes one
 * conditional child per option hands this card an array, and an array of
 * `null`s looks like content to a plain truthiness test. Every options body is
 * an element.
 */
function hasBody(children: ReactNode): boolean {
  if (Array.isArray(children)) {
    return children.some((child: ReactNode) => hasBody(child));
  }
  return isValidElement(children);
}

/** One detector: its name and description, the Off / Log only / Block choice, and its options. */
export function DetectorCard({
  label,
  description,
  choice,
  onChoiceChange,
  disabled,
  children,
}: Readonly<{
  label: string;
  description: string;
  choice: DetectorChoice;
  onChoiceChange: (next: DetectorChoice) => void;
  disabled: boolean;
  children?: ReactNode;
}>) {
  const { t } = useTranslation();
  const options = [
    { value: 'off' as const, label: t('common.off') },
    { value: 'log' as const, label: t('organizationGuardrails.choiceLog') },
    { value: 'block' as const, label: t('codeReviewer.decision.block') },
  ];
  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text className="text-sm font-medium text-foreground">{label}</Text>
        <Text variant="caption">{description}</Text>
      </View>
      <SegmentedControl
        options={options}
        value={choice}
        onChange={onChoiceChange}
        disabled={disabled}
        accessibilityLabel={label}
      />
      {choice !== 'off' && hasBody(children) ? (
        <View className={disabled ? 'pointer-events-none opacity-50' : undefined}>{children}</View>
      ) : null}
    </View>
  );
}

export function PiiGroupsField({
  groups,
  onToggle,
  disabled,
}: Readonly<{
  groups: readonly PiiGroup[];
  onToggle: (group: PiiGroup) => void;
  disabled: boolean;
}>) {
  const { t } = useTranslation();
  return (
    <View className="gap-2">
      <Text className="text-sm font-medium text-foreground">
        {t('organizationGuardrails.piiEntities')}
      </Text>
      <View className="flex-row flex-wrap gap-2">
        {PII_GROUPS.map(group => (
          <FilterChip
            key={group}
            label={t(PII_GROUP_LABELS[group])}
            selected={groups.includes(group)}
            disabled={disabled}
            onPress={() => {
              onToggle(group);
            }}
          />
        ))}
      </View>
    </View>
  );
}
