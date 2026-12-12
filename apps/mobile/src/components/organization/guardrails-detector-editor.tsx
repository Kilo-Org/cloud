import { isValidElement, type ReactNode } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { FilterChip } from '@/components/ui/filter-chip';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Text } from '@/components/ui/text';
import {
  type DetectorChoice,
  PII_ENTITIES,
  type PiiEntity,
} from '@/lib/organization/guardrails-draft';

const PII_ENTITY_LABEL_KEYS = {
  pii: 'organizationGuardrails.pii.personalData.label',
  secrets: 'organizationGuardrails.pii.secrets.label',
} satisfies Record<(typeof PII_ENTITIES)[number], string>;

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

/** The PII detector's two data kinds, each a chip the admin turns on or off. */
export function PiiEntitiesField({
  entities,
  onChange,
  disabled,
}: Readonly<{
  entities: readonly PiiEntity[];
  onChange: (next: PiiEntity[]) => void;
  disabled: boolean;
}>) {
  const { t } = useTranslation();
  return (
    <View className="gap-2">
      <Text className="text-sm font-medium text-foreground">
        {t('organizationGuardrails.piiEntities')}
      </Text>
      <View className="flex-row flex-wrap gap-2">
        {PII_ENTITIES.map(entity => {
          const selected = entities.includes(entity);
          return (
            <FilterChip
              key={entity}
              label={t(PII_ENTITY_LABEL_KEYS[entity])}
              selected={selected}
              disabled={disabled}
              onPress={() => {
                onChange(
                  selected ? entities.filter(value => value !== entity) : [...entities, entity]
                );
              }}
            />
          );
        })}
      </View>
    </View>
  );
}
