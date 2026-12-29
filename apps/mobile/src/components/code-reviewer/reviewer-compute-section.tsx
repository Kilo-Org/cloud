import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ChoiceRow } from '@/components/ui/choice-row';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { resolveReviewComputeState, type ReviewComputeState } from '@/lib/code-reviewer-compute';
import {
  type ConfigPatch,
  isPersonal,
  type ReviewComputeAllocation,
  type ReviewerPlatform,
} from '@/lib/code-reviewer-config';
import { useReviewerComputeOffers } from '@/lib/hooks/use-reviewer-compute';

/** Reserves the loaded section's label and rows while a saved choice loads. */
export function ReviewerComputeSectionSkeleton() {
  const { t } = useTranslation();
  return (
    <Section label={t('cloudAgent.compute.title')}>
      <Text variant="muted">{t('codeReviewer.compute.description')}</Text>
      <RowGroup>
        <RowSkeleton subtitle className="opacity-60" />
        <RowSkeleton subtitle className="opacity-60" />
      </RowGroup>
    </Section>
  );
}

/**
 * The pure compute selector surface: Kilo default plus each review-capable
 * BYOC offer. Unavailable offers and a saved choice that is no longer usable
 * stay visible with their reason, and the controls disable for a read-only
 * member or an in-flight save.
 */
export function ReviewerComputeSectionView({
  state,
  canEdit,
  isSaving = false,
  onSelect,
  onRetry,
}: Readonly<{
  state: ReviewComputeState;
  canEdit: boolean;
  isSaving?: boolean;
  onSelect: (allocation: ReviewComputeAllocation | null) => void;
  onRetry: () => void;
}>) {
  const { t } = useTranslation();

  if (state.status === 'hidden') {
    return null;
  }
  if (state.status === 'loading') {
    return <ReviewerComputeSectionSkeleton />;
  }

  const disabled = !canEdit || isSaving;
  const choices = state.status === 'ready' ? state.choices : [state.savedChoice];
  const error = state.status === 'error';

  return (
    <Section label={t('cloudAgent.compute.title')}>
      <Text variant="muted">{t('codeReviewer.compute.description')}</Text>
      {!canEdit ? (
        <Text variant="muted" className="text-xs">
          {t('codeReviewer.compute.readOnly')}
        </Text>
      ) : null}
      {error ? (
        <Card>
          <Text variant="muted">{t('codeReviewer.compute.loadFailed')}</Text>
          <Button
            variant="outline"
            size="sm"
            onPress={() => {
              onRetry();
            }}
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        </Card>
      ) : null}
      <RadioGroup label={t('cloudAgent.compute.title')}>
        <RowGroup>
          <ChoiceRow
            label={t('organization.auditLog.detail.dataCollection.followSetting')}
            selected={state.savedAllocation === null}
            disabled={disabled}
            onPress={() => {
              if (state.savedAllocation !== null) {
                onSelect(null);
              }
            }}
          />
          {choices.map(choice => {
            const unavailableReason = choice.unavailableReason;
            const description = error ? undefined : unavailableReason;
            const unavailable = !error && unavailableReason !== undefined;
            return (
              <ChoiceRow
                key={choice.allocation}
                label={choice.label}
                description={description}
                selected={state.savedAllocation === choice.allocation}
                disabled={disabled || unavailable}
                onPress={() => {
                  if (
                    unavailableReason === undefined &&
                    state.savedAllocation !== choice.allocation
                  ) {
                    onSelect(choice.allocation);
                  }
                }}
              />
            );
          })}
        </RowGroup>
      </RadioGroup>
    </Section>
  );
}

/**
 * Organization-only Compute section for the Code Reviewer overview. Personal
 * scopes never mount it, and the offers query stays disabled for them.
 */
export function ReviewerComputeSection({
  scope,
  platform,
  savedAllocation,
  canEdit,
  isSaving = false,
  onSave,
  enabled = true,
}: Readonly<{
  scope: string;
  platform: ReviewerPlatform;
  savedAllocation: ReviewComputeAllocation | null;
  canEdit: boolean;
  isSaving?: boolean;
  onSave: (patch: ConfigPatch) => void;
  enabled?: boolean;
}>) {
  const personal = isPersonal(scope);
  const offers = useReviewerComputeOffers(scope, platform, {
    enabled: enabled && !personal,
  });
  const state = resolveReviewComputeState({
    savedAllocation,
    capabilities: offers.data,
    isLoading: offers.isLoading,
    isError: offers.isError,
  });

  if (personal) {
    return null;
  }

  return (
    <ReviewerComputeSectionView
      state={state}
      canEdit={canEdit}
      isSaving={isSaving}
      onRetry={() => {
        void offers.refetch();
      }}
      onSelect={allocation => {
        onSave({ sandboxAllocation: allocation });
      }}
    />
  );
}
