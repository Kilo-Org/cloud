import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Card } from '@/components/ui/card';
import { ChoiceRow } from '@/components/ui/choice-row';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import { type ReviewComputeChoice, reviewComputeReasonKey } from '@/lib/code-reviewer-compute';

type ComputeSectionProps = {
  choices: ReviewComputeChoice[];
  /** The saved allocation, possibly retired or no longer offered. */
  savedAllocation: SandboxAllocation | null;
  value: SandboxAllocation | null;
  canEdit: boolean;
  /** `null` means Kilo default is saving; `undefined` means no save is in flight. */
  busyAllocation: SandboxAllocation | null | undefined;
  onSelect: (allocation: SandboxAllocation | null) => void;
};

export function ComputeSection({
  choices,
  savedAllocation,
  value,
  canEdit,
  busyAllocation,
  onSelect,
}: Readonly<ComputeSectionProps>) {
  const { t } = useTranslation();
  const busy = busyAllocation !== undefined;
  const savedChoice = choices.find(choice => choice.allocation === savedAllocation);
  const unavailableSavedReason =
    value !== null && value === savedAllocation ? savedChoice?.unavailableReason : undefined;

  const reasonText = (reason: string): string => {
    const key = reviewComputeReasonKey(reason);
    return key === undefined ? reason : t(key);
  };

  return (
    <View className="gap-4">
      <Card>
        <Text className="text-sm font-medium">{t('cloudAgent.compute.title')}</Text>
        <Text variant="muted" className="text-xs">
          {t('codeReviewer.compute.description')}
        </Text>
      </Card>

      <RadioGroup label={t('cloudAgent.compute.title')}>
        <RowGroup>
          <ChoiceRow
            label={t('organization.auditLog.detail.dataCollection.followSetting')}
            description={t('codeReviewer.compute.defaultDescription')}
            selected={value === null}
            disabled={!canEdit || busy}
            busy={busyAllocation === null}
            onPress={() => {
              onSelect(null);
            }}
          />
          {choices.map(choice => (
            <ChoiceRow
              key={choice.allocation}
              label={choice.label}
              description={
                choice.unavailableReason === undefined
                  ? undefined
                  : reasonText(choice.unavailableReason)
              }
              selected={value === choice.allocation}
              disabled={!canEdit || busy || choice.unavailableReason !== undefined}
              busy={busyAllocation === choice.allocation}
              onPress={() => {
                onSelect(choice.allocation);
              }}
            />
          ))}
        </RowGroup>
      </RadioGroup>

      {unavailableSavedReason === undefined ? null : (
        <AccessibleStatus
          message={t('codeReviewer.compute.savedUnavailable', {
            reason: reasonText(unavailableSavedReason),
          })}
          tone="status"
          className="text-xs"
        />
      )}
    </View>
  );
}
