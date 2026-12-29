'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Command, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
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

const REPOSITORY_PICKER_ITEM_HEIGHT = 44;
const REPOSITORY_PICKER_VIEWPORT_HEIGHT = 256;
const REPOSITORY_PICKER_OVERSCAN = 4;

const REPOSITORY_OVERRIDE_CARD_ESTIMATED_HEIGHT = 240;
const REPOSITORY_OVERRIDE_CARD_OVERSCAN_MARGIN = '480px 0px';

/**
 * Half-open range of repository rows to mount for the fixed-height picker
 * window. The mounted count stays proportional to the viewport, not the list.
 */
export function computeRepositoryPickerWindow(
  repositoryCount: number,
  scrollTop: number
): { start: number; end: number } {
  if (repositoryCount <= 0) return { start: 0, end: 0 };
  const visibleCount = Math.ceil(REPOSITORY_PICKER_VIEWPORT_HEIGHT / REPOSITORY_PICKER_ITEM_HEIGHT);
  const firstVisible = Math.floor(Math.max(0, scrollTop) / REPOSITORY_PICKER_ITEM_HEIGHT);
  const start = Math.min(
    Math.max(0, repositoryCount - 1),
    Math.max(0, firstVisible - REPOSITORY_PICKER_OVERSCAN)
  );
  const end = Math.min(repositoryCount, start + visibleCount + REPOSITORY_PICKER_OVERSCAN * 2);
  return { start, end };
}

/**
 * Whether a scroll position moved the mounted picker window. Scroll events
 * inside the same half-open range must not rerender the Command tree.
 */
export function shouldUpdateRepositoryPickerScroll(
  repositoryCount: number,
  currentRange: { start: number; end: number },
  nextScrollTop: number
): boolean {
  const nextRange = computeRepositoryPickerWindow(repositoryCount, nextScrollTop);
  return nextRange.start !== currentRange.start || nextRange.end !== currentRange.end;
}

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
            <RepositoryOverrideCardSlot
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

/**
 * Mounts the interactive card body only once its slot approaches the viewport.
 * The placeholder is identical on the server and during hydration, keeps the
 * repository name searchable and focusable for keyboard users, and mounts the
 * card on focus so offscreen controls stay reachable. An already-mounted card
 * stays mounted so local focus and branch input survive scrolling.
 */
function RepositoryOverrideCardSlot(props: RepositoryOverrideCardItemProps) {
  const key = repositoryIdKey(props.card.repositoryId);
  const [mounted, setMounted] = useState(false);
  const focusOnMountRef = useRef(false);
  const slotRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (mounted) return;
    const slot = slotRef.current;
    if (!slot) return;
    if (typeof IntersectionObserver === 'undefined') {
      setMounted(true);
      return;
    }
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setMounted(true);
          observer.disconnect();
        }
      },
      { rootMargin: REPOSITORY_OVERRIDE_CARD_OVERSCAN_MARGIN }
    );
    observer.observe(slot);
    return () => observer.disconnect();
  }, [mounted]);

  useEffect(() => {
    if (!mounted || !focusOnMountRef.current) return;
    focusOnMountRef.current = false;
    cardRef.current?.focus();
  }, [mounted]);

  const mountFromKeyboard = useCallback(() => {
    focusOnMountRef.current = true;
    setMounted(true);
  }, []);

  if (!mounted) {
    return (
      <div
        ref={slotRef}
        className="bg-surface-inset rounded-lg p-4"
        style={{ minHeight: REPOSITORY_OVERRIDE_CARD_ESTIMATED_HEIGHT }}
        data-repository-override-placeholder={key}
      >
        <button
          type="button"
          className="focus-visible:ring-ring/50 font-mono text-sm focus-visible:ring-[3px] focus-visible:outline-none"
          aria-label={`Show per-repository settings for ${props.card.repoFullName}`}
          onFocus={mountFromKeyboard}
          onClick={mountFromKeyboard}
        >
          {props.card.repoFullName}
        </button>
      </div>
    );
  }

  return (
    <div ref={cardRef} tabIndex={-1} data-repository-override-card={key}>
      <div ref={slotRef} className="rounded-lg">
        <RepositoryOverrideCardItem {...props} />
      </div>
    </div>
  );
}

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

  useEffect(() => {
    if (disabled || noneLeft) setOpen(false);
  }, [disabled, noneLeft]);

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
      {open && !disabled && !noneLeft && (
        <PopoverContent className="w-[min(24rem,calc(100vw-2rem))] p-0" align="start">
          <AddRepositoryOverridePicker
            repositories={repositories}
            onSelect={onSelect}
            onClose={() => setOpen(false)}
          />
        </PopoverContent>
      )}
    </Popover>
  );
}

function AddRepositoryOverridePicker({
  repositories,
  onSelect,
  onClose,
}: {
  repositories: RepositoryOption[];
  onSelect: (repository: RepositoryOption) => void;
  onClose: () => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const latestScrollTopRef = useRef(0);
  const [search, setSearch] = useState('');
  const [scrollTop, setScrollTop] = useState(0);

  const normalizedSearch = search.trim().toLowerCase();
  const filteredRepositories = useMemo(
    () =>
      normalizedSearch.length === 0
        ? repositories
        : repositories.filter(repository =>
            repository.full_name.toLowerCase().includes(normalizedSearch)
          ),
    [normalizedSearch, repositories]
  );
  const repositoryCount = filteredRepositories.length;
  const windowRange = useMemo(
    () => computeRepositoryPickerWindow(repositoryCount, latestScrollTopRef.current),
    // scrollTop changes whenever the mounted range moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [repositoryCount, scrollTop]
  );
  const visibleRepositories = useMemo(
    () => filteredRepositories.slice(windowRange.start, windowRange.end),
    [filteredRepositories, windowRange.start, windowRange.end]
  );
  const repositoryCountRef = useRef(repositoryCount);
  repositoryCountRef.current = repositoryCount;
  const windowRangeRef = useRef(windowRange);
  windowRangeRef.current = windowRange;

  const handleSearchChange = useCallback((nextSearch: string) => {
    setSearch(nextSearch);
    setScrollTop(0);
    latestScrollTopRef.current = 0;
    const list = listRef.current;
    if (list) list.scrollTop = 0;
  }, []);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const handleScroll = () => {
      const nextScrollTop = list.scrollTop;
      latestScrollTopRef.current = nextScrollTop;
      if (
        !shouldUpdateRepositoryPickerScroll(
          repositoryCountRef.current,
          windowRangeRef.current,
          nextScrollTop
        )
      ) {
        return;
      }
      setScrollTop(nextScrollTop);
    };
    list.addEventListener('scroll', handleScroll, { passive: true });
    return () => list.removeEventListener('scroll', handleScroll);
  }, []);

  return (
    <Command shouldFilter={false}>
      <CommandInput placeholder="Search repositories..." onValueChange={handleSearchChange} />
      <CommandList ref={listRef} className="max-h-64 overflow-auto">
        {filteredRepositories.length === 0 ? (
          <div className="py-6 text-center text-sm">No repositories match your search</div>
        ) : (
          <div
            style={{
              position: 'relative',
              height: filteredRepositories.length * REPOSITORY_PICKER_ITEM_HEIGHT,
            }}
          >
            {visibleRepositories.map((repository, offset) => {
              const index = windowRange.start + offset;
              return (
                <CommandItem
                  key={repositoryIdKey(repository.id)}
                  value={repository.full_name}
                  onSelect={() => {
                    onSelect(repository);
                    onClose();
                  }}
                  className="font-mono"
                  style={{
                    position: 'absolute',
                    top: index * REPOSITORY_PICKER_ITEM_HEIGHT,
                    left: 4,
                    right: 4,
                    height: REPOSITORY_PICKER_ITEM_HEIGHT,
                  }}
                >
                  <span className="min-w-0 flex-1 truncate" title={repository.full_name}>
                    {repository.full_name}
                  </span>
                </CommandItem>
              );
            })}
          </div>
        )}
      </CommandList>
    </Command>
  );
}
