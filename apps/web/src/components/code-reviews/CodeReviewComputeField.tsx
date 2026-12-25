'use client';

import { useQuery } from '@tanstack/react-query';
import type { SelectableSandboxAllocation } from '@kilocode/worker-utils/sandbox-allocation';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useTRPC } from '@/lib/trpc/utils';
import {
  reviewComputeChoices,
  savedReviewComputeChoice,
  savedReviewComputeReason,
  type ReviewComputeChoice,
} from './review-compute-offers';

export { reviewComputeChoices, savedReviewComputeReason };
export type { ReviewComputeChoice };

/** Select value that means "no choice": the dedicated Kilo review container. */
export const DEFAULT_REVIEW_COMPUTE_VALUE = '__kilo_default__';

/** How the section sits among the rest of the form's settings. */
export type ReviewComputeSectionVariant = 'card' | 'divider';

export type ReviewComputeSectionProps = {
  choices: ReviewComputeChoice[];
  /** The saved allocation, possibly no longer offered. */
  savedAllocation: string | null;
  value: string | null;
  onChange: (allocation: SelectableSandboxAllocation | null) => void;
  disabled?: boolean;
  id?: string;
  /** `card` is a self-contained box; `divider` separates stacked flat sections. */
  variant?: ReviewComputeSectionVariant;
};

/**
 * The one Compute control for organization review settings. It renders nothing
 * when no review-capable offer exists and there is no saved choice to clear, so
 * an organization that sandbox selection does not serve keeps today's form.
 */
export function ReviewComputeSection({
  choices,
  savedAllocation,
  value,
  onChange,
  disabled,
  id = 'review-compute',
  variant = 'card',
}: ReviewComputeSectionProps) {
  const offered = choices.filter(choice => choice.unavailableReason === undefined);
  const savedChoice = choices.find(choice => choice.allocation === savedAllocation);
  const savedNotOffered =
    savedAllocation !== null && savedChoice === undefined ? savedAllocation : null;
  // A saved choice must stay visible (and clearable) even when nothing is offered.
  if (offered.length === 0 && savedAllocation === null) return null;

  const selectValue = value ?? DEFAULT_REVIEW_COMPUTE_VALUE;
  const selectedLabel =
    selectValue === DEFAULT_REVIEW_COMPUTE_VALUE
      ? 'Kilo default'
      : (choices.find(choice => choice.allocation === selectValue)?.label ?? selectValue);

  const appearance =
    variant === 'divider' ? 'border-t border-border pt-6' : 'rounded-lg border border-border p-4';

  return (
    <section aria-labelledby={`${id}-heading`} className={`space-y-3 ${appearance}`}>
      <div className="space-y-1">
        <Label htmlFor={id} id={`${id}-heading`} className="text-base font-semibold">
          Compute
        </Label>
        <p className="text-muted-foreground text-sm">
          Choose the machine each code review runs on. Kilo default uses the dedicated review
          compute.
        </p>
      </div>
      <Select
        value={selectValue}
        onValueChange={next =>
          onChange(
            next === DEFAULT_REVIEW_COMPUTE_VALUE ? null : (next as SelectableSandboxAllocation)
          )
        }
        disabled={disabled}
      >
        <SelectTrigger
          id={id}
          className="min-h-11 w-full focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
        >
          <SelectValue placeholder="Kilo default">{selectedLabel}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT_REVIEW_COMPUTE_VALUE}>Kilo default</SelectItem>
          {choices.map(choice => (
            <SelectItem
              key={choice.allocation}
              value={choice.allocation}
              disabled={choice.unavailableReason !== undefined}
            >
              {choice.unavailableReason === undefined
                ? choice.label
                : `${choice.label} — ${choice.unavailableReason}`}
            </SelectItem>
          ))}
          {savedNotOffered !== null && (
            <SelectItem value={savedNotOffered} disabled>
              {savedNotOffered} — This compute allocation is no longer offered
            </SelectItem>
          )}
        </SelectContent>
      </Select>
      {value !== null && value === savedAllocation && savedChoice?.unavailableReason ? (
        <p className="text-muted-foreground text-sm" role="status">
          The saved compute allocation is unavailable: {savedChoice.unavailableReason}. Choose Kilo
          default or another option, then save.
        </p>
      ) : null}
    </section>
  );
}

export type CodeReviewComputeFieldProps = {
  organizationId: string;
  repositoryType: 'github' | 'gitlab' | 'bitbucket';
  savedAllocation: string | null;
  value: string | null;
  onChange: (allocation: SelectableSandboxAllocation | null) => void;
  disabled?: boolean;
  variant?: ReviewComputeSectionVariant;
};

/**
 * Organization-only Compute field. The offers come from the same Cloud Agent
 * query the sandbox picker uses, so eligibility (BYOC enrollment, paid compute,
 * selection allowlists) has one owner. Personal forms never render this.
 */
export function CodeReviewComputeField({
  organizationId,
  repositoryType,
  savedAllocation,
  value,
  onChange,
  disabled = false,
  variant,
}: CodeReviewComputeFieldProps) {
  const trpc = useTRPC();
  const offers = useQuery(
    trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryOptions({
      organizationId,
      repositoryType,
      // Review-ready offers: the same capability dispatch uses, so an
      // allocation that cannot run a review is shown (and refused on save) here too.
      capability: 'review',
    })
  );

  if (offers.isError || !offers.data) return null;
  const capabilities = offers.data;
  const choices = reviewComputeChoices(capabilities);

  if (savedAllocation !== null && !choices.some(choice => choice.allocation === savedAllocation)) {
    choices.push(
      savedReviewComputeChoice(
        capabilities,
        savedAllocation,
        savedReviewComputeReason(capabilities, savedAllocation)
      )
    );
  }

  return (
    <ReviewComputeSection
      choices={choices}
      savedAllocation={savedAllocation}
      value={value}
      onChange={onChange}
      disabled={disabled || offers.isFetching}
      variant={variant}
    />
  );
}
