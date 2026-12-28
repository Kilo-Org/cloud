import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { type TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { RowGroup } from '@/components/ui/row-group';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import {
  type ReviewComputeCapabilities,
  type ReviewComputeChoice,
  reviewComputePickerChoices,
  type ReviewComputePickerState,
  reviewComputePickerState,
  type ReviewComputeReason,
  savedReviewComputeReason,
} from '@/lib/code-reviewer-compute';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

type ComputePickerSheetProps = {
  visible: boolean;
  savedAllocation: SandboxAllocation | null;
  value: SandboxAllocation | null;
  capabilities: ReviewComputeCapabilities | undefined;
  isLoading: boolean;
  isError: boolean;
  isRetrying?: boolean;
  canEdit: boolean;
  saving?: boolean;
  onSelect: (allocation: SandboxAllocation | null) => void;
  onRetry: () => void;
  onClose: () => void;
};

function reasonLabel(reason: ReviewComputeReason, t: TFunction): string {
  return reason.kind === 'server' ? reason.message : t(reason.key);
}

function PickerBody({
  state,
  savedReason,
  choices,
  value,
  disabled,
  canEdit,
  isRetrying,
  onSelect,
  onRetry,
  t,
}: Readonly<{
  state: ReviewComputePickerState;
  savedReason: ReviewComputeReason | undefined;
  choices: readonly ReviewComputeChoice[];
  value: SandboxAllocation | null;
  disabled: boolean;
  canEdit: boolean;
  isRetrying: boolean;
  onSelect: (allocation: SandboxAllocation | null) => void;
  onRetry: () => void;
  t: TFunction;
}>) {
  if (state === 'loading') {
    return (
      <View className="flex-row items-center justify-center gap-3 py-6">
        <ActivityIndicator />
        <Text variant="muted">{t('codeReviewer.compute.loading')}</Text>
      </View>
    );
  }
  if (state === 'error') {
    return (
      <View className="items-center gap-3 py-6">
        <Text variant="muted">{t('codeReviewer.compute.error')}</Text>
        <Button
          variant="outline"
          accessibilityLabel={t('common.retry')}
          loading={isRetrying}
          disabled={isRetrying}
          onPress={onRetry}
        >
          <Text>{t('common.retry')}</Text>
        </Button>
      </View>
    );
  }
  if (state === 'empty') {
    return (
      <Text variant="muted" className="py-6 text-center">
        {t('codeReviewer.compute.empty')}
      </Text>
    );
  }
  return (
    <>
      <Text variant="muted" className="text-sm">
        {t('codeReviewer.compute.description')}
      </Text>
      {savedReason !== undefined ? (
        <View className="gap-1 rounded-xl bg-warn-tile-bg p-4">
          <Text className="text-sm font-medium">
            {t('codeReviewer.compute.unavailableSavedTitle')}
          </Text>
          <Text variant="muted" className="text-xs">
            {reasonLabel(savedReason, t)}
          </Text>
          <Text variant="muted" className="text-xs">
            {t('codeReviewer.compute.unavailableSavedDescription')}
          </Text>
        </View>
      ) : null}
      <RowGroup>
        <ChoiceRow
          label={t('organization.auditLog.detail.dataCollection.followSetting')}
          description={t('codeReviewer.compute.kiloDefaultDescription')}
          selected={value === null}
          disabled={disabled}
          onPress={() => {
            onSelect(null);
          }}
        />
        {choices.map(choice => {
          const description =
            choice.unavailableReason === undefined
              ? undefined
              : reasonLabel(choice.unavailableReason, t);
          return (
            <ChoiceRow
              key={choice.allocation}
              label={choice.label}
              description={description}
              selected={value === choice.allocation}
              disabled={disabled || choice.unavailableReason !== undefined}
              onPress={() => {
                onSelect(choice.allocation);
              }}
            />
          );
        })}
      </RowGroup>
      {!canEdit ? (
        <Text variant="muted" className="text-center text-xs">
          {t('codeReviewer.compute.readOnly')}
        </Text>
      ) : null}
    </>
  );
}

/**
 * Organization Code Reviewer compute picker. It renders one surface per read
 * state (loading, empty, error with retry, happy, unavailable saved value) and
 * lets only editors change the saved allocation; selecting Kilo default sends
 * `null` to clear the stored choice.
 */
export function ComputePickerSheet({
  visible,
  savedAllocation,
  value,
  capabilities,
  isLoading,
  isError,
  isRetrying = false,
  canEdit,
  saving = false,
  onSelect,
  onRetry,
  onClose,
}: ComputePickerSheetProps) {
  const { t } = useTranslation();
  const state = reviewComputePickerState({
    capabilities,
    isLoading,
    isError,
    savedAllocation,
  });
  const choices = reviewComputePickerChoices(capabilities, savedAllocation);
  const savedReason =
    savedAllocation === null ? undefined : savedReviewComputeReason(capabilities, savedAllocation);

  return (
    <Sheet visible={visible} onClose={onClose}>
      <View accessibilityViewIsModal>
        <SheetHeader
          title={t('cloudAgent.compute.title')}
          onDone={onClose}
          doneLabel={t('common.close')}
          topInset="never"
          underHandle
        />
        <ScrollView contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}>
          <PickerBody
            state={state}
            savedReason={savedReason}
            choices={choices}
            value={value}
            disabled={!canEdit || saving}
            canEdit={canEdit}
            isRetrying={isRetrying}
            onSelect={onSelect}
            onRetry={onRetry}
            t={t}
          />
        </ScrollView>
      </View>
    </Sheet>
  );
}
