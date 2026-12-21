import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  INPUT_DETECTOR_LABELS,
  inputDetectorDescription,
} from '@/components/organization/guardrails-copy';
import { DetectorCard, PiiGroupsField } from '@/components/organization/guardrails-detector-editor';
import {
  SettingsSection,
  SettingsValueRow,
} from '@/components/organization/settings-form-sections';
import { MenuSheet } from '@/components/ui/menu-sheet';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import {
  detectorChoice,
  type GuardrailsDraft,
  hasBlockingDetector,
  INPUT_DETECTOR_IDS,
  type OrgGuardrailsGroup,
  withInputDetectorChoice,
} from '@/lib/organization/guardrails-draft';

/**
 * The input guardrail: its master switch, the members it applies to, and the
 * detectors that scan requests on the way in. The PII detector also lets
 * admins choose which Enkrypt groups to scan for.
 */
export function InputGuardrailsSection({
  draft,
  groups,
  disabled,
  onChange,
}: Readonly<{
  draft: GuardrailsDraft;
  groups: readonly OrgGuardrailsGroup[];
  disabled: boolean;
  onChange: (update: (current: GuardrailsDraft) => GuardrailsDraft) => void;
}>) {
  const { t } = useTranslation();
  const [groupPickerOpen, setGroupPickerOpen] = useState(false);
  const selectedGroupName =
    draft.groupId == null
      ? t('organizationGuardrails.applyToAllMembers')
      : (groups.find(group => group.id === draft.groupId)?.name ?? draft.groupId);

  return (
    <SettingsSection
      title={t('organizationGuardrails.inputTitle')}
      description={t('organizationGuardrails.inputDescription')}
      enabled={draft.inputEnabled}
      switchDisabled={disabled}
      onEnabledChange={next => {
        onChange(current => ({ ...current, inputEnabled: next }));
      }}
      intro={
        <RowGroup>
          <SettingsValueRow
            label={t('organizationGuardrails.applyTo')}
            value={selectedGroupName}
            disabled={disabled}
            onPress={
              groups.length > 0 || draft.groupId != null
                ? () => {
                    setGroupPickerOpen(true);
                  }
                : undefined
            }
          />
        </RowGroup>
      }
    >
      {/* The hint explains the Off / Log only / Block choices of the cards
          below, so it sits with them at the inner gap instead of under the
          scope row, which it does not describe. The Block notice follows the
          cards, so choosing Block never moves the control just pressed. */}
      <View className="gap-3">
        <Text variant="caption">{t('organizationGuardrails.detectorsHint')}</Text>
        <View className="gap-6">
          {INPUT_DETECTOR_IDS.map(id => (
            <DetectorCard
              key={id}
              label={t(INPUT_DETECTOR_LABELS[id])}
              description={inputDetectorDescription(t, id)}
              choice={detectorChoice(draft.detectors[id])}
              disabled={disabled}
              onChoiceChange={choice => {
                onChange(current => ({
                  ...current,
                  detectors: withInputDetectorChoice(current.detectors, id, choice),
                }));
              }}
            >
              {id === 'pii' ? (
                <PiiGroupsField
                  groups={draft.detectors.pii.groups}
                  disabled={disabled}
                  onToggle={group => {
                    onChange(current => {
                      const { pii } = current.detectors;
                      const nextGroups = pii.groups.includes(group)
                        ? pii.groups.filter(value => value !== group)
                        : [...pii.groups, group];
                      return {
                        ...current,
                        detectors: { ...current.detectors, pii: { ...pii, groups: nextGroups } },
                      };
                    });
                  }}
                />
              ) : null}
            </DetectorCard>
          ))}
        </View>
        {hasBlockingDetector(draft.detectors) ? (
          <Text variant="caption">{t('organizationGuardrails.blockingDelayNotice')}</Text>
        ) : null}
      </View>

      <MenuSheet
        visible={groupPickerOpen}
        title={t('organizationGuardrails.applyTo')}
        options={[
          {
            label: t('organizationGuardrails.applyToAllMembers'),
            selected: draft.groupId == null,
          },
          ...groups.map(group => ({
            label: group.name,
            selected: draft.groupId === group.id,
          })),
        ]}
        cancelLabel={t('common.cancel')}
        onSelect={index => {
          const groupId = index === 0 ? null : (groups[index - 1]?.id ?? null);
          onChange(current => ({ ...current, groupId }));
          setGroupPickerOpen(false);
        }}
        onClose={() => {
          setGroupPickerOpen(false);
        }}
      />
    </SettingsSection>
  );
}
