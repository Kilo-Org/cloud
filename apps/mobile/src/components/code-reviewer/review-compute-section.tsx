import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ChoiceRow } from '@/components/ui/choice-row';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Cpu } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { SectionHeader } from '@/components/ui/section-header';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { SheetHeader } from '@/components/sheet-header';
import {
  type ReviewComputeChoice,
  reviewComputeChoices,
  savedReviewComputeChoice,
  savedReviewComputeReason,
} from '@/components/code-reviewer/review-compute-offers';
import { type ReviewerPlatform, type ReviewSandboxAllocation } from '@/lib/code-reviewer-config';
import { useReviewComputeOptions } from '@/lib/hooks/use-review-compute-options';

/** A bounded picker list so a long offer list cannot push the sheet off-screen. */
const OPTIONS_MAX_HEIGHT = 360;

type ReviewComputeRowProps = {
  choices: readonly ReviewComputeChoice[];
  /** The saved allocation, possibly no longer offered. */
  savedAllocation: ReviewSandboxAllocation | null;
  value: ReviewSandboxAllocation | null;
  onChoose: () => void;
  disabled?: boolean;
};

/**
 * The Compute row and its saved-unavailable notice. It renders nothing when no
 * review-capable offer exists and there is no saved choice to clear, so an
 * organization that sandbox selection does not serve keeps today's form.
 */
export function ReviewComputeRow({
  choices,
  savedAllocation,
  value,
  onChoose,
  disabled = false,
}: Readonly<ReviewComputeRowProps>) {
  const { t } = useTranslation();
  const offered = choices.filter(choice => choice.unavailableReason === undefined);
  const savedChoice = choices.find(choice => choice.allocation === savedAllocation);
  const savedUnavailableReason =
    value !== null && value === savedAllocation ? savedChoice?.unavailableReason : undefined;

  // A saved choice must stay visible (and clearable) even when nothing is offered.
  if (offered.length === 0 && savedAllocation === null) {
    return null;
  }

  const selectedLabel =
    value === null
      ? t('organization.auditLog.detail.dataCollection.followSetting')
      : (choices.find(choice => choice.allocation === value)?.label ?? value);

  return (
    <View className="gap-3">
      <SectionHeader label={t('cloudAgent.compute.title')} />
      <RowGroup leadingTile>
        <ConfigureRow
          icon={Cpu}
          title={t('codeReviewer.compute.choose')}
          subtitle={selectedLabel}
          subtitleNumberOfLines={2}
          disabled={disabled}
          onPress={disabled ? undefined : onChoose}
        />
      </RowGroup>
      {savedUnavailableReason !== undefined ? (
        <View className="gap-2">
          <AccessibleStatus
            tone="warn"
            className="text-xs"
            message={t('codeReviewer.compute.savedUnavailableNotice')}
          />
          <Text className="text-xs text-warn">{`\u2068${savedUnavailableReason}\u2069`}</Text>
        </View>
      ) : null}
    </View>
  );
}

type ReviewComputeSheetProps = {
  visible: boolean;
  onClose: () => void;
  choices: readonly ReviewComputeChoice[];
  value: ReviewSandboxAllocation | null;
  onChange: (allocation: ReviewSandboxAllocation | null) => void;
  disabled?: boolean;
};

/**
 * The Compute picker sheet. Mounted beside the screen content rather than
 * inside a scroll view so its native surface is never clipped by a scrolling
 * ancestor.
 */
export function ReviewComputeSheet({
  visible,
  onClose,
  choices,
  value,
  onChange,
  disabled = false,
}: Readonly<ReviewComputeSheetProps>) {
  const { t } = useTranslation();
  return (
    <Sheet visible={visible} onClose={onClose} dismissGestures={false}>
      <SheetHeader
        title={t('cloudAgent.compute.title')}
        onDone={onClose}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <ScrollView
        style={{ maxHeight: OPTIONS_MAX_HEIGHT }}
        contentContainerClassName="px-4 pt-3 pb-4"
        showsVerticalScrollIndicator={false}
      >
        <RowGroup>
          <ChoiceRow
            label={t('organization.auditLog.detail.dataCollection.followSetting')}
            selected={value === null}
            disabled={disabled}
            onPress={() => {
              onChange(null);
              onClose();
            }}
          />
          {choices.map(choice => (
            <ChoiceRow
              key={choice.allocation}
              label={choice.label}
              description={choice.unavailableReason}
              selected={value === choice.allocation}
              disabled={disabled || choice.unavailableReason !== undefined}
              onPress={() => {
                onChange(choice.allocation);
                onClose();
              }}
            />
          ))}
        </RowGroup>
      </ScrollView>
    </Sheet>
  );
}

type ReviewComputeSectionViewProps = Omit<ReviewComputeRowProps, 'onChoose'> & {
  onChange: (allocation: ReviewSandboxAllocation | null) => void;
};

function ReviewComputeSectionView({
  choices,
  savedAllocation,
  value,
  onChange,
  disabled = false,
}: Readonly<ReviewComputeSectionViewProps>) {
  const [sheetVisible, setSheetVisible] = useState(false);
  const closeSheet = () => {
    setSheetVisible(false);
  };
  return (
    <>
      <ReviewComputeRow
        choices={choices}
        savedAllocation={savedAllocation}
        value={value}
        disabled={disabled}
        onChoose={() => {
          setSheetVisible(true);
        }}
      />
      <ReviewComputeSheet
        visible={sheetVisible}
        onClose={closeSheet}
        choices={choices}
        value={value}
        onChange={onChange}
        disabled={disabled}
      />
    </>
  );
}

/**
 * Organization-only Compute setting. Offers come from the same Cloud Agent
 * query the sandbox picker uses, so eligibility has one owner. Personal
 * scopes never mount this component.
 */
export function ReviewComputeSection({
  organizationId,
  platform,
  savedAllocation,
  value,
  onChange,
  disabled = false,
}: Readonly<{
  organizationId: string;
  platform: ReviewerPlatform;
  savedAllocation: ReviewSandboxAllocation | null;
  value: ReviewSandboxAllocation | null;
  onChange: (allocation: ReviewSandboxAllocation | null) => void;
  disabled?: boolean;
}>) {
  const offers = useReviewComputeOptions(organizationId, platform);
  if (offers.isError || offers.data === undefined) {
    return null;
  }
  const choices = reviewComputeChoices(offers.data);
  if (savedAllocation !== null && !choices.some(choice => choice.allocation === savedAllocation)) {
    choices.push(
      savedReviewComputeChoice(
        offers.data,
        savedAllocation,
        savedReviewComputeReason(offers.data, savedAllocation)
      )
    );
  }
  return (
    <ReviewComputeSectionView
      choices={choices}
      savedAllocation={savedAllocation}
      value={value}
      onChange={onChange}
      disabled={disabled || offers.isFetching}
    />
  );
}
