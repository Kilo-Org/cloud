'use client';

import { memo, useMemo, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { thinkingEffortLabel } from '@/lib/code-reviews/core/model-variants';
import { repositoryIdKey, type RepositoryId } from '@/lib/code-reviews/core/repository-id';
import type {
  RepositoryModelOverrideValue,
  RepositoryOverrideCard,
} from './repository-override-cards';
import { RepositorySkipBranchesEditor } from './BranchExclusions';

export type RepositoryOverrideCardState = RepositoryOverrideCard & {
  override: RepositoryModelOverrideValue | null;
  branches: string[];
  councilEnabled: boolean;
};

type RepositoryOption = {
  id: RepositoryId;
  full_name: string;
};

type RepositoryOverrideSectionProps = {
  cards: RepositoryOverrideCardState[];
  /** Every repository the provider picker offers today, for the add control. */
  repositories: RepositoryOption[];
  /** The global defaults every card inherits until it overrides them. */
  inheritedModelSlug: string;
  inheritedThinkingEffort: string | null;
  models: ModelOption[];
  isLoadingModels: boolean;
  /** False when this owner cannot use council review; the toggle is then hidden. */
  councilAvailable: boolean;
  disabled?: boolean;
  onAddRepository: (repository: RepositoryOption) => void;
  onRemoveRepository: (repositoryId: RepositoryId) => void;
  onOverrideChange: (
    repositoryId: RepositoryId,
    value: RepositoryModelOverrideValue | null
  ) => void;
  onBranchesChange: (repositoryId: RepositoryId, repoFullName: string, branches: string[]) => void;
  onCouncilChange: (repositoryId: RepositoryId, enabled: boolean) => void;
};

/**
 * Per-repository overrides, add-on-demand.
 *
 * A card exists only for a repository that has a saved setting or was added in
 * this session. Adding or removing a card never changes the review scope, and a
 * scope change never adds or removes a card.
 */
export const RepositoryOverrideSection = memo(function RepositoryOverrideSection({
  cards,
  repositories,
  inheritedModelSlug,
  inheritedThinkingEffort,
  models,
  isLoadingModels,
  councilAvailable,
  disabled = false,
  onAddRepository,
  onRemoveRepository,
  onOverrideChange,
  onBranchesChange,
  onCouncilChange,
}: RepositoryOverrideSectionProps) {
  const listedKeys = useMemo(
    () => new Set(cards.map(card => repositoryIdKey(card.repositoryId))),
    [cards]
  );
  const addableRepositories = useMemo(
    () => repositories.filter(repository => !listedKeys.has(repositoryIdKey(repository.id))),
    [listedKeys, repositories]
  );
  const branchEntryCount = cards.filter(card => card.branches.length > 0).length;

  return (
    <section
      className="space-y-4 border-t border-border pt-6"
      aria-labelledby="per-repository-overrides-heading"
    >
      <div className="space-y-1">
        <h3 id="per-repository-overrides-heading" className="text-base font-semibold">
          Per-repository overrides
        </h3>
        <p className="text-muted-foreground text-sm">
          Override the global defaults for a repository. Every other repository keeps using the
          global defaults. Adding or removing a repository here does not change which repositories
          are reviewed automatically — use Review scope for that.
        </p>
      </div>

      {cards.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          No per-repository overrides yet. Every repository uses the global defaults.
        </p>
      ) : (
        <div className="space-y-3">
          {cards.map(card => (
            <RepositoryOverrideCardItem
              key={repositoryIdKey(card.repositoryId)}
              card={card}
              inheritedModelSlug={inheritedModelSlug}
              inheritedThinkingEffort={inheritedThinkingEffort}
              models={models}
              isLoadingModels={isLoadingModels}
              councilAvailable={councilAvailable}
              branchEntryCount={branchEntryCount}
              disabled={disabled}
              onRemoveRepository={onRemoveRepository}
              onOverrideChange={onOverrideChange}
              onBranchesChange={onBranchesChange}
              onCouncilChange={onCouncilChange}
            />
          ))}
        </div>
      )}

      <AddRepositoryOverrideButton
        repositories={addableRepositories}
        disabled={disabled}
        onSelect={onAddRepository}
      />
    </section>
  );
});

function sameOverrideValue(
  left: RepositoryModelOverrideValue | null,
  right: RepositoryModelOverrideValue | null
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.repoFullName === right.repoFullName &&
    left.modelSlug === right.modelSlug &&
    left.thinkingEffort === right.thinkingEffort
  );
}

/**
 * Parents rebuild the whole card list on every per-repository edit, so compare
 * card values instead of object identities to let unchanged cards skip.
 */
function sameOverrideCard(
  left: RepositoryOverrideCardState,
  right: RepositoryOverrideCardState
): boolean {
  if (left === right) return true;
  if (
    left.repositoryId !== right.repositoryId ||
    left.repoFullName !== right.repoFullName ||
    left.availability !== right.availability ||
    left.inScope !== right.inScope ||
    left.councilEnabled !== right.councilEnabled ||
    left.branches.length !== right.branches.length ||
    !sameOverrideValue(left.override, right.override)
  ) {
    return false;
  }
  return left.branches.every((branch, index) => branch === right.branches[index]);
}

type RepositoryOverrideCardItemProps = {
  card: RepositoryOverrideCardState;
  inheritedModelSlug: string;
  inheritedThinkingEffort: string | null;
  models: ModelOption[];
  isLoadingModels: boolean;
  councilAvailable: boolean;
  branchEntryCount: number;
  disabled: boolean;
  onRemoveRepository: (repositoryId: RepositoryId) => void;
  onOverrideChange: (
    repositoryId: RepositoryId,
    value: RepositoryModelOverrideValue | null
  ) => void;
  onBranchesChange: (repositoryId: RepositoryId, repoFullName: string, branches: string[]) => void;
  onCouncilChange: (repositoryId: RepositoryId, enabled: boolean) => void;
};

function RepositoryOverrideCardItemImpl({
  card,
  inheritedModelSlug,
  inheritedThinkingEffort,
  models,
  isLoadingModels,
  councilAvailable,
  branchEntryCount,
  disabled,
  onRemoveRepository,
  onOverrideChange,
  onBranchesChange,
  onCouncilChange,
}: RepositoryOverrideCardItemProps) {
  const override = card.override;
  const overrideVariants = useMemo(
    () => models.find(model => model.id === override?.modelSlug)?.variants ?? [],
    [models, override?.modelSlug]
  );
  const councilControlId = `council-${repositoryIdKey(card.repositoryId)}`;

  return (
    <div className="bg-surface-inset space-y-4 rounded-lg p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <p className="truncate font-mono text-sm" title={card.repoFullName}>
            {card.repoFullName}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {!card.inScope && <Badge variant="warning">Outside automatic review scope</Badge>}
            {card.availability === 'unavailable' && (
              <Badge variant="outline">Not in the repository list</Badge>
            )}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-muted-foreground min-h-11 min-w-11 px-2 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9 sm:min-w-9"
          onClick={() => onRemoveRepository(card.repositoryId)}
          disabled={disabled}
          aria-label={`Remove per-repository settings for ${card.repoFullName}`}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>

      {!card.inScope && (
        <p className="text-muted-foreground text-sm">
          This repository is not reviewed automatically. Its saved settings stay here and apply
          again when it returns to the review scope.
        </p>
      )}
      {card.availability === 'unavailable' && (
        <p className="text-muted-foreground text-sm">
          This repository is not in the current repository list. Its saved settings stay here and
          apply again when the provider lists it again.
        </p>
      )}

      <div className="space-y-2">
        <Label>Model</Label>
        {override ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <ModelCombobox
              variant="compact"
              models={models}
              isLoading={isLoadingModels}
              value={override.modelSlug}
              disabled={disabled}
              className="min-h-11 sm:min-h-9"
              onValueChange={modelSlug =>
                onOverrideChange(card.repositoryId, {
                  ...override,
                  modelSlug,
                  // The prior effort may not exist on the newly chosen model.
                  thinkingEffort: null,
                })
              }
            />
            {overrideVariants.length > 0 && (
              <Select
                value={override.thinkingEffort ?? '__default__'}
                onValueChange={variant =>
                  onOverrideChange(card.repositoryId, {
                    ...override,
                    thinkingEffort: variant === '__default__' ? null : variant,
                  })
                }
                disabled={disabled}
              >
                <SelectTrigger
                  className="min-h-11 w-full focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9 sm:w-44"
                  aria-label={`Thinking effort for ${card.repoFullName}`}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__default__">Model default effort</SelectItem>
                  {overrideVariants.map(variant => (
                    <SelectItem key={variant} value={variant}>
                      {thinkingEffortLabel(variant)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
              onClick={() => onOverrideChange(card.repositoryId, null)}
              disabled={disabled}
            >
              Use global model
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-muted-foreground text-sm">
              Inherits the global default:{' '}
              <span className="text-foreground font-mono">{inheritedModelSlug}</span>
              {inheritedThinkingEffort !== null && (
                <> ({thinkingEffortLabel(inheritedThinkingEffort)})</>
              )}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
              onClick={() =>
                onOverrideChange(card.repositoryId, {
                  repoFullName: card.repoFullName,
                  modelSlug: inheritedModelSlug,
                  thinkingEffort: inheritedThinkingEffort,
                })
              }
              disabled={disabled}
            >
              Override model
            </Button>
          </div>
        )}
        {override && (
          <p className="text-muted-foreground text-sm">
            Global default: <span className="font-mono">{inheritedModelSlug}</span>
            {inheritedThinkingEffort !== null && (
              <> ({thinkingEffortLabel(inheritedThinkingEffort)})</>
            )}
          </p>
        )}
      </div>

      <RepositorySkipBranchesEditor
        branches={card.branches}
        onBranchesChange={branches =>
          onBranchesChange(card.repositoryId, card.repoFullName, branches)
        }
        repositoryEntryCount={branchEntryCount}
        disabled={disabled}
      />

      {councilAvailable && (
        <div className="space-y-2 border-t border-border pt-4">
          <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-9">
            <label
              htmlFor={councilControlId}
              className="flex min-h-11 min-w-0 cursor-pointer items-center text-sm font-medium sm:min-h-9"
            >
              Council review
            </label>
            <Switch
              id={councilControlId}
              checked={card.councilEnabled}
              onCheckedChange={enabled => onCouncilChange(card.repositoryId, enabled)}
              disabled={disabled}
              aria-describedby={`${councilControlId}-description`}
              className="shrink-0"
            />
          </div>
          <p
            id={`${councilControlId}-description`}
            className="text-muted-foreground text-sm font-normal"
          >
            Run the shared council review for this repository instead of the single reviewer.
            {!card.inScope && ' Applies when the repository returns to the review scope.'}
          </p>
        </div>
      )}
    </div>
  );
}

const RepositoryOverrideCardItem = memo(
  RepositoryOverrideCardItemImpl,
  areRepositoryOverrideCardItemPropsEqual
);

function areRepositoryOverrideCardItemPropsEqual(
  previous: RepositoryOverrideCardItemProps,
  next: RepositoryOverrideCardItemProps
): boolean {
  return (
    sameOverrideCard(previous.card, next.card) &&
    previous.inheritedModelSlug === next.inheritedModelSlug &&
    previous.inheritedThinkingEffort === next.inheritedThinkingEffort &&
    previous.models === next.models &&
    previous.isLoadingModels === next.isLoadingModels &&
    previous.councilAvailable === next.councilAvailable &&
    previous.branchEntryCount === next.branchEntryCount &&
    previous.disabled === next.disabled &&
    previous.onRemoveRepository === next.onRemoveRepository &&
    previous.onOverrideChange === next.onOverrideChange &&
    previous.onBranchesChange === next.onBranchesChange &&
    previous.onCouncilChange === next.onCouncilChange
  );
}

function AddRepositoryOverrideButton({
  repositories,
  onSelect,
  disabled,
}: {
  repositories: RepositoryOption[];
  onSelect: (repository: RepositoryOption) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const noneLeft = repositories.length === 0;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || noneLeft}
          className="min-h-11 gap-1.5 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          Add repository override
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[min(24rem,calc(100vw-2rem))] p-0" align="start">
        <Command>
          <CommandInput placeholder="Search repositories..." />
          <CommandEmpty>No repositories match your search</CommandEmpty>
          <CommandList className="max-h-64 overflow-auto">
            <CommandGroup>
              {repositories.map(repository => (
                <CommandItem
                  key={repositoryIdKey(repository.id)}
                  value={repository.full_name}
                  onSelect={() => {
                    onSelect(repository);
                    setOpen(false);
                  }}
                  className="min-h-11 font-mono sm:min-h-9"
                >
                  {repository.full_name}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
