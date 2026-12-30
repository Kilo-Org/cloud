import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { type TFunction } from 'i18next';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, type TextStyle, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { ConfigureRow } from '@/components/ui/configure-row';
import { AlertCircle, AlertTriangle, Server } from '@/components/ui/icons';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Sheet } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import {
  type ReviewComputeCapabilities,
  reviewComputeModel,
  type ReviewComputeUnavailableReason,
} from '@/lib/code-reviewer-compute';
import { isPersonal } from '@/lib/code-reviewer-config';
import {
  type ReviewComputeRepositoryType,
  useReviewComputeOffers,
} from '@/lib/hooks/use-review-compute-offers';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

type OffersState = 'loading' | 'error' | 'ready';

/**
 * Start alignment for banner copy that wraps. `auto` leaves each line on the
 * paragraph direction the shared Text names, which is the interface's start
 * edge (right in RTL), and it must be a style so no surrounding text class
 * can re-centre the wrapped lines.
 */
const BANNER_TEXT_ALIGN = { textAlign: 'auto' } as const satisfies TextStyle;

type ComputeAllocationSectionProps = Readonly<{
  scope: string;
  repositoryType: ReviewComputeRepositoryType;
  savedAllocation: SandboxAllocation | null;
  canEdit: boolean;
  isSaving: boolean;
  onSelect: (allocation: SandboxAllocation | null) => void;
}>;

type ComputeAllocationSectionViewProps = Readonly<{
  capabilities: ReviewComputeCapabilities | undefined;
  offersState: OffersState;
  savedAllocation: SandboxAllocation | null;
  canEdit: boolean;
  isSaving: boolean;
  onSelect: (allocation: SandboxAllocation | null) => void;
  onRetryOffers?: () => void;
}>;

function unavailableReasonText(reason: ReviewComputeUnavailableReason, t: TFunction): string {
  switch (reason.kind) {
    case 'offer': {
      return reason.message;
    }
    case 'kilo-hosted': {
      return t('codeReviewer.compute.reason.kiloHosted');
    }
    case 'unsupported-provider': {
      return t('codeReviewer.compute.reason.unsupportedProvider');
    }
    case 'disabled': {
      return t('codeReviewer.compute.reason.disabled');
    }
    case 'not-offered': {
      return t('codeReviewer.compute.reason.notOffered');
    }
    default: {
      return t('codeReviewer.compute.reason.notOffered');
    }
  }
}

/**
 * Organization-only Compute allocation setting for Code Reviewer. Personal
 * scopes return before mounting the offers query so the org-bound UTS
 * procedure is never called for a personal config.
 */
export function ComputeAllocationSection(props: ComputeAllocationSectionProps) {
  if (isPersonal(props.scope)) {
    return null;
  }
  return <OrganizationComputeAllocationSection {...props} />;
}

function OrganizationComputeAllocationSection(props: ComputeAllocationSectionProps) {
  const { scope, repositoryType, ...rest } = props;
  const offers = useReviewComputeOffers(scope, repositoryType);
  let offersState: OffersState = 'loading';
  if (offers.data !== undefined) {
    offersState = 'ready';
  } else if (offers.isError) {
    offersState = 'error';
  }
  return (
    <ComputeAllocationSectionView
      capabilities={offers.data}
      offersState={offersState}
      onRetryOffers={() => {
        void offers.refetch();
      }}
      {...rest}
    />
  );
}

/** Presentational Compute section shared by the overviews and the dev fixture. */
export function ComputeAllocationSectionView({
  capabilities,
  offersState,
  savedAllocation,
  canEdit,
  isSaving,
  onSelect,
  onRetryOffers,
}: ComputeAllocationSectionViewProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const [pickerOpen, setPickerOpen] = useState(false);
  const model = reviewComputeModel(capabilities, savedAllocation);
  const disabled = !canEdit || isSaving;
  const computeTitle = t('cloudAgent.compute.title');
  const rowTitle = t('codeReviewer.compute.rowTitle');
  const kiloDefaultLabel = t('organization.auditLog.detail.dataCollection.followSetting');

  // Show the loading shape until offers settle; a saved value stays visible and
  // clearable even when the offer read has not answered.
  if (offersState === 'loading' && savedAllocation === null) {
    return (
      <Section label={computeTitle}>
        <View className="gap-1">
          <Skeleton className="h-4 w-full max-w-sm bg-muted-soft" />
          <Skeleton className="h-4 w-2/3 max-w-sm bg-muted-soft" />
        </View>
        <RowGroup leadingTile>
          <RowSkeleton tile subtitle rowFrame />
        </RowGroup>
      </Section>
    );
  }

  // No review-capable offer and nothing saved: keep the existing form unchanged.
  if (offersState === 'error' && savedAllocation === null) {
    return null;
  }
  if (offersState === 'ready' && !model.visible) {
    return null;
  }

  const selectedLabel =
    savedAllocation === null ? kiloDefaultLabel : (model.savedChoice?.label ?? savedAllocation);
  const savedReason = model.savedChoice?.unavailableReason;

  return (
    <Section label={computeTitle}>
      <Text variant="muted" className="text-xs">
        {t('codeReviewer.compute.description')}
      </Text>
      <RowGroup leadingTile>
        <ConfigureRow
          icon={Server}
          title={rowTitle}
          subtitle={selectedLabel}
          onPress={() => {
            setPickerOpen(true);
          }}
          disabled={disabled}
          accessibilityLabel={t('codeReviewer.compute.rowLabel', { value: selectedLabel })}
        />
      </RowGroup>
      {savedReason === undefined ? null : (
        <View className="flex-row items-start gap-2 rounded-xl border border-warn-tile-border bg-warn-tile-bg p-3">
          <AlertTriangle size={16} color={colors.warn} />
          <View className="min-w-0 flex-1 gap-1">
            <AccessibleStatus
              tone="warn"
              message={t('codeReviewer.compute.savedUnavailable')}
              className="text-sm"
              style={BANNER_TEXT_ALIGN}
            />
            <Text
              direction={savedReason.kind === 'offer' ? 'auto' : undefined}
              className="text-xs text-warn"
            >
              {unavailableReasonText(savedReason, t)}
            </Text>
          </View>
        </View>
      )}
      {offersState === 'error' ? (
        <View className="flex-row items-center gap-2 rounded-xl border border-destructive p-3">
          <AlertCircle size={16} color={colors.destructive} />
          <AccessibleStatus
            tone="error"
            message={t('codeReviewer.compute.loadFailed')}
            className="min-w-0 flex-1 text-sm"
            style={BANNER_TEXT_ALIGN}
          />
          <Button
            variant="outline"
            size="sm"
            className={STATE_ACTION_CLASS}
            accessibilityLabel={t('common.retry')}
            onPress={() => {
              onRetryOffers?.();
            }}
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        </View>
      ) : null}
      <Sheet
        visible={pickerOpen}
        onClose={() => {
          setPickerOpen(false);
        }}
        dismissGestures={false}
        snapPoints={['60%']}
      >
        <View className="flex-1 bg-background">
          <SheetHeader
            title={computeTitle}
            onDone={() => {
              setPickerOpen(false);
            }}
            doneLabel={t('common.close')}
            topInset="never"
            underHandle
          />
          <ScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
            <RadioGroup label={computeTitle}>
              <RowGroup>
                <ChoiceRow
                  label={kiloDefaultLabel}
                  description={t('codeReviewer.compute.kiloDefaultDescription')}
                  selected={savedAllocation === null}
                  disabled={disabled}
                  onPress={() => {
                    onSelect(null);
                    setPickerOpen(false);
                  }}
                />
                {model.choices.map(choice => {
                  const reason =
                    choice.unavailableReason === undefined
                      ? undefined
                      : unavailableReasonText(choice.unavailableReason, t);
                  return (
                    <ChoiceRow
                      key={choice.allocation}
                      label={choice.label}
                      description={reason}
                      selected={savedAllocation === choice.allocation}
                      disabled={disabled || choice.unavailableReason !== undefined}
                      onPress={() => {
                        onSelect(choice.allocation);
                        setPickerOpen(false);
                      }}
                    />
                  );
                })}
              </RowGroup>
            </RadioGroup>
          </ScrollView>
        </View>
      </Sheet>
    </Section>
  );
}
