'use client';

import { useId } from 'react';
import { Box, TriangleAlert } from 'lucide-react';
import {
  getSandboxAllocationRequest,
  type SandboxDestination,
  type SelectableSandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import { useComputePrice } from '@/hooks/useComputePrice';
import { kiloContainersInstance } from '@/lib/cloud-agent/compute-price';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';
import {
  describeUnavailableSandbox,
  groupChoicesByProvider,
  toSelectableAllocation,
  withSavedChoice,
  type DefaultSandboxDescription,
  type SandboxAllocationChoice,
} from './settings-options';

const NONE = 'none';

type SandboxSelectProps = {
  organizationId?: string;
  value: SelectableSandboxAllocation | null;
  choices: SandboxAllocationChoice[];
  unavailableReason: string | undefined;
  noneLabel: string;
  /** What `noneLabel` resolves to. Shown beside it so the default is not a mystery. */
  noneDescription?: DefaultSandboxDescription;
  /** The sandbox `noneLabel` resolves to, so its compute price can be shown. */
  noneDestination?: SandboxDestination;
  labelledBy: string;
  disabled: boolean;
  className?: string;
  layout?: 'compact' | 'detailed';
  onChange: (allocation: SelectableSandboxAllocation | null) => void;
};

export function SandboxSelect({
  organizationId,
  value,
  choices,
  unavailableReason,
  noneLabel,
  noneDescription,
  noneDestination,
  labelledBy,
  disabled,
  className,
  layout = 'detailed',
  onChange,
}: SandboxSelectProps) {
  const noteId = useId();
  const options = withSavedChoice(choices, value, unavailableReason);
  const selected = options.find(choice => choice.allocation === value);
  const hasKiloDestination =
    (Boolean(value) || options.length > 0) &&
    (kiloContainersInstance(noneDestination) !== null ||
      options.some(
        choice =>
          (choice === selected || !choice.unavailableReason) &&
          kiloContainersInstance(getSandboxAllocationRequest(choice.allocation)) !== null
      ));
  const priceOf = useComputePrice(organizationId, hasKiloDestination);
  const nonePrice = priceOf(noneDestination);
  const warning = selected?.unavailableReason;
  const selectedPrice = selected
    ? priceOf(getSandboxAllocationRequest(selected.allocation))
    : nonePrice;

  // Nothing to choose from and nothing saved: show where sessions run instead
  // of a control that cannot be used.
  if (!value && options.length === 0) {
    return (
      <p className={cn('text-sm tabular-nums', className)}>{noneDescription?.full ?? noneLabel}</p>
    );
  }

  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <Select
        value={value ?? NONE}
        onValueChange={next => onChange(next === NONE ? null : toSelectableAllocation(next))}
        disabled={disabled}
      >
        <SelectTrigger
          className={cn(
            'text-foreground w-full text-left *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:line-clamp-none *:data-[slot=select-value]:block',
            layout === 'detailed' && 'py-2 whitespace-normal data-[size=default]:h-auto'
          )}
          title={layout === 'compact' ? selected?.provider : undefined}
          aria-labelledby={labelledBy}
          aria-describedby={warning ? noteId : undefined}
        >
          <SelectValue className="min-w-0">
            <span className="flex min-w-0 items-center gap-3">
              <Box className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
              <span className="block min-w-0 space-y-1">
                <span
                  className={cn(
                    'block font-medium tabular-nums',
                    layout === 'compact' && 'truncate'
                  )}
                >
                  {selected?.instance ?? noneLabel}
                </span>
                {layout === 'detailed' && (selected?.provider || noneDescription) && (
                  <span className="text-muted-foreground block text-xs leading-5 tabular-nums">
                    {selected?.provider ?? noneDescription?.summary}
                    {selectedPrice && ` · ${selectedPrice}`}
                  </span>
                )}
              </span>
            </span>
          </SelectValue>
        </SelectTrigger>
        <SelectContent className="max-w-[calc(100vw-2rem)]">
          <SelectItem value={NONE} textValue={noneLabel}>
            <span className="block min-w-0 py-1">
              <span className="block">{noneLabel}</span>
              {(noneDescription || nonePrice) && (
                <span className="text-muted-foreground block text-xs tabular-nums">
                  {[noneDescription?.summary, nonePrice].filter(Boolean).join(' · ')}
                </span>
              )}
            </span>
          </SelectItem>
          {options.length > 0 && <SelectSeparator />}
          {groupChoicesByProvider(options).map(group => (
            <SelectGroup key={group.provider}>
              <SelectLabel>{group.provider}</SelectLabel>
              {group.choices.map(choice => {
                const price = choice.unavailableReason
                  ? 'Unavailable'
                  : priceOf(getSandboxAllocationRequest(choice.allocation));
                return (
                  <SelectItem
                    key={choice.allocation}
                    value={choice.allocation}
                    textValue={choice.instance}
                    disabled={!!choice.unavailableReason}
                  >
                    <span className="tabular-nums">
                      {choice.instance}
                      {price && <span className="text-muted-foreground"> · {price}</span>}
                    </span>
                  </SelectItem>
                );
              })}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
      {warning && (
        <p id={noteId} className="text-status-warning flex items-start gap-1.5 text-xs">
          <TriangleAlert className="text-status-warning-icon mt-px size-3.5 shrink-0" aria-hidden />
          {describeUnavailableSandbox(warning)}
        </p>
      )}
    </div>
  );
}
