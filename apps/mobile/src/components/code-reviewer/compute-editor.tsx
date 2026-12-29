import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { RefusalStatus } from '@/components/refusal-status';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Server } from '@/components/ui/icons';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { type ReviewComputeChoice } from '@/lib/code-reviewer-compute';
import { type TrialRefusalAction } from '@/lib/trial-refusal';
import { cn } from '@/lib/utils';

export type ComputeEditorFailure = {
  message: string;
  action?: TrialRefusalAction;
  retryable: boolean;
  retrying?: boolean;
  onRetry: () => void;
};

type ComputeEditorProps = Readonly<{
  choices: ReviewComputeChoice[];
  savedAllocation: SandboxAllocation | null;
  selected: SandboxAllocation | null;
  /** `undefined` means idle; `null` means the Kilo default selection is saving. */
  pending?: SandboxAllocation | null;
  disabled?: boolean;
  failure?: ComputeEditorFailure | null;
  onSelect: (allocation: SandboxAllocation | null) => void;
}>;

/** Loading placeholder for the compute picker, at the row primitives' geometry. */
export function ComputeEditorSkeleton() {
  return (
    <View className="gap-3">
      <View className="gap-1">
        <Skeleton className="h-4 w-full rounded bg-muted-soft" />
        <Skeleton className="h-4 w-2/3 rounded bg-muted-soft" />
      </View>
      <RowGroup>
        {Array.from({ length: 3 }, (_, index) => (
          <RowSkeleton key={index} />
        ))}
      </RowGroup>
    </View>
  );
}

function sentence(value: string): string {
  return `${value.trim().replace(/[.!?]+$/u, '')}.`;
}

/**
 * The organization-only review compute picker: Kilo default plus the
 * review-ready BYOC offers and any unavailable saved allocation.
 */
export function ComputeEditor({
  choices,
  savedAllocation,
  selected,
  pending,
  disabled = false,
  failure = null,
  onSelect,
}: ComputeEditorProps) {
  const { t } = useTranslation();
  const savedChoice =
    savedAllocation === null
      ? undefined
      : choices.find(choice => choice.allocation === savedAllocation);
  const savedUnavailable =
    savedAllocation !== null && selected === savedAllocation
      ? savedChoice?.unavailableReason
      : undefined;
  const busy = pending !== undefined;
  const rowsDisabled = disabled || busy;

  return (
    <View className="gap-3">
      <Text variant="muted">{t('codeReviewer.compute.description')}</Text>

      {disabled && (
        <Text variant="muted">{t('profile.providerKeys.kiloCreditsFallback.readOnly')}</Text>
      )}

      {savedUnavailable !== undefined && (
        <View className="rounded-xl bg-warn-tile-bg p-4">
          <AccessibleStatus
            tone="status"
            className="text-sm font-medium text-foreground"
            message={t('codeReviewer.compute.savedUnavailable', {
              reason: sentence(savedUnavailable),
            })}
          />
        </View>
      )}

      {choices.length === 0 && savedAllocation === null ? (
        <EmptyState
          placement="top"
          icon={Server}
          title={t('codeReviewer.compute.emptyTitle')}
          description={t('codeReviewer.compute.emptyDescription')}
        />
      ) : (
        <RadioGroup label={t('cloudAgent.compute.title')}>
          <RowGroup>
            <ChoiceRow
              label={t('organization.auditLog.detail.dataCollection.followSetting')}
              selected={selected === null}
              disabled={rowsDisabled}
              busy={pending === null}
              onPress={() => {
                onSelect(null);
              }}
            />
            {choices.map(choice => (
              <ChoiceRow
                key={choice.allocation}
                label={choice.label}
                description={choice.unavailableReason}
                selected={selected === choice.allocation}
                disabled={rowsDisabled || choice.unavailableReason !== undefined}
                busy={pending === choice.allocation}
                onPress={() => {
                  onSelect(choice.allocation);
                }}
              />
            ))}
          </RowGroup>
        </RadioGroup>
      )}

      {failure !== null && (
        <View className="gap-3 rounded-xl bg-warn-tile-bg p-4">
          <RefusalStatus
            message={failure.message}
            action={failure.action}
            className="text-sm font-medium text-foreground"
          />
          {failure.retryable && (
            <Button
              variant="outline"
              size="sm"
              className={cn(STATE_ACTION_CLASS, 'mt-3 self-start')}
              loading={Boolean(failure.retrying)}
              accessibilityLabel={t('common.retry')}
              onPress={() => {
                failure.onRetry();
              }}
            >
              <Text>{t('common.retry')}</Text>
            </Button>
          )}
        </View>
      )}
    </View>
  );
}
