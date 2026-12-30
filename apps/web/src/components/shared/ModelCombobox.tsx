'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { BookOpenCheck, Brain, ChevronsUpDown, Check, Image, Star } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  buildModelListLayout,
  computeVirtualWindowRange,
  createModelOptionGroupingIndex,
  createModelSearchIndex,
  filterModelSearchIndex,
  groupIndexedModelOptions,
  MODEL_OPTION_ROW_HEIGHT,
  NO_FAVORITES,
  resolveModelListScrollWindow,
  type ModelOption,
} from './model-combobox-options';
import { favoriteToggleAction } from '@kilocode/app-shared/model-variants';
import { useModelFavorites } from '@/lib/hooks/use-model-preferences';
import { usePreferredModels } from './usePreferredModels';

export type { ModelOption };
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatShortModelDisplayName } from '@/lib/format-model-name';
import {
  BYOK_MODEL_LABEL,
  FREE_MODEL_DATA_LABEL,
  FREE_MODEL_FREE_LABEL,
  getFreeModelDataTooltip,
  mayTrainOnYourPrompts,
  modelDataDisclosureBadges,
} from '@/components/shared/free-model-data-disclosure';

export type ModelComboboxProps = {
  label?: string;
  helperText?: string;
  models: ModelOption[];
  value?: string;
  onValueChange: (value: string) => void;
  isLoading?: boolean;
  /** Start loading a deferred catalog on pointer, keyboard, or open intent. */
  onLoadModels?: () => void;
  error?: string;
  placeholder?: string;
  searchPlaceholder?: string;
  noResultsText?: string;
  emptyStateText?: string;
  loadingText?: string;
  required?: boolean;
  /** Compact variant for inline use (e.g., chat footer) - hides label, helper text, and uses smaller styling */
  variant?: 'full' | 'compact';
  /** Optional className for the trigger button */
  className?: string;
  /** Whether the combobox is disabled */
  disabled?: boolean;
  /** Optional model option rendered above grouped models without an id subtitle. */
  pinnedModel?: ModelOption;
  /**
   * Render the popover as a modal layer. Required when the combobox is
   * itself inside a Radix Dialog — without this, the dialog's focus/pointer
   * scope intercepts wheel events on the portaled popover and the list
   * cannot be scrolled.
   */
  modal?: boolean;
  /** Optional aria-label for the trigger button, overriding the default accessible name */
  triggerAriaLabel?: string;
  /** Optional id for the trigger button/label pair. Set this when rendering more than one full-variant combobox on a page to avoid duplicate DOM ids. */
  id?: string;
  /**
   * Show favorite stars and a Favorites group, persisted to the user's cloud
   * model preferences. Favorites are per-user and shared with the mobile app.
   */
  favorites?: boolean;
};

export const ModelCombobox = memo(function ModelCombobox({
  label = 'Model',
  helperText,
  models,
  value,
  onValueChange,
  isLoading,
  onLoadModels,
  error,
  placeholder = 'Select a model',
  searchPlaceholder = 'Search models...',
  noResultsText = 'No models match your search',
  emptyStateText = 'No models available',
  loadingText = 'Loading models...',
  required = false,
  variant = 'full',
  className,
  disabled = false,
  pinnedModel,
  modal = false,
  triggerAriaLabel,
  id = 'model-combobox',
  favorites,
}: ModelComboboxProps) {
  const [open, setOpen] = useState(false);
  const handleOpenChange = (value: boolean) => {
    if (value) onLoadModels?.();
    setOpen(value);
  };
  const triggerRef = useRef<HTMLButtonElement>(null);
  const preferredModels = usePreferredModels();
  const {
    favorites: favoriteModels,
    favoritesError,
    refetchFavorites,
    addFavorite,
    removeFavorite,
  } = useModelFavorites({ enabled: favorites === true });
  const handleSelectModel = useCallback(
    (modelId: string) => {
      onValueChange(modelId);
      setOpen(false);
    },
    [onValueChange]
  );

  const selectedModel = useMemo(() => {
    if (pinnedModel && pinnedModel.id === value) return pinnedModel;
    return models.find(model => model?.id === value);
  }, [models, pinnedModel, value]);
  const isCompact = variant === 'compact';
  const showLabel = !isCompact && label;
  const selectedCollectsData =
    selectedModel?.showGatewayMetadata !== false && mayTrainOnYourPrompts(selectedModel);
  const defersCatalog = onLoadModels !== undefined;

  if (isLoading && !defersCatalog) {
    if (isCompact) {
      return <Skeleton className={cn('h-9 w-40 pointer-coarse:min-h-11', className)} />;
    }
    return (
      <div className="space-y-2">
        {showLabel && (
          <Label>
            {label} {required && <span className="text-red-400">*</span>}
          </Label>
        )}
        <Skeleton className="h-9 w-full pointer-coarse:min-h-11" />
        <p className="text-muted-foreground text-xs">{loadingText}</p>
      </div>
    );
  }

  if (error) {
    if (isCompact) {
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={triggerAriaLabel}
              className={cn(
                'h-9 border-red-400/50 text-red-400 pointer-coarse:min-h-11',
                className
              )}
              disabled
            >
              Error
            </Button>
          </TooltipTrigger>
          <TooltipContent>{error}</TooltipContent>
        </Tooltip>
      );
    }
    return (
      <div className="space-y-2">
        {showLabel && (
          <Label>
            {label} {required && <span className="text-red-400">*</span>}
          </Label>
        )}
        <div className="rounded-md border border-red-400/50 bg-red-400/10 px-3 py-2 text-sm text-red-400">
          {error}
        </div>
      </div>
    );
  }

  if ((!models || models.length === 0) && !pinnedModel && !defersCatalog) {
    if (isCompact) {
      return (
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={triggerAriaLabel}
          className={cn('text-muted-foreground h-9 pointer-coarse:min-h-11', className)}
          disabled
        >
          No models
        </Button>
      );
    }
    return (
      <div className="space-y-2">
        {showLabel && (
          <Label>
            {label} {required && <span className="text-red-400">*</span>}
          </Label>
        )}
        <div className="rounded-md border border-gray-600 bg-gray-800/50 px-3 py-2 text-sm text-gray-400">
          {emptyStateText}
        </div>
      </div>
    );
  }

  // Compact variant - just the popover trigger without wrapper
  if (isCompact) {
    return (
      <Popover
        open={disabled ? false : open}
        onOpenChange={disabled ? undefined : handleOpenChange}
        modal={modal}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            role="combobox"
            aria-label={triggerAriaLabel}
            aria-expanded={open}
            disabled={disabled}
            className={cn('h-9 pointer-coarse:min-h-11 justify-between gap-1.5', className)}
            ref={triggerRef}
            onPointerEnter={onLoadModels}
            onFocus={onLoadModels}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate">
                {selectedModel ? formatShortModelDisplayName(selectedModel.name) : placeholder}
              </span>
              {selectedCollectsData && <FreeModelDataIcon />}
            </span>
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[min(24rem,calc(100vw-2rem))] p-0" align="start">
          {open && !disabled && (
            <ModelComboboxContent
              models={models}
              value={value}
              pinnedModel={pinnedModel}
              preferredModels={preferredModels}
              favorites={favorites === true}
              favoriteModels={favoriteModels}
              favoritesError={favoritesError}
              onRetryFavorites={refetchFavorites}
              addFavorite={addFavorite}
              removeFavorite={removeFavorite}
              onSelect={handleSelectModel}
              searchPlaceholder={searchPlaceholder}
              noResultsText={noResultsText}
              isLoading={isLoading}
              emptyStateText={emptyStateText}
              loadingText={loadingText}
            />
          )}
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <div className="space-y-2">
      {showLabel && (
        <Label htmlFor={id}>
          {label} {required && <span className="text-red-400">*</span>}
        </Label>
      )}
      <Popover
        open={disabled ? false : open}
        onOpenChange={disabled ? undefined : handleOpenChange}
        modal={modal}
      >
        <PopoverTrigger asChild>
          <Button
            id={id}
            onPointerEnter={onLoadModels}
            onFocus={onLoadModels}
            type="button"
            variant="outline"
            role="combobox"
            aria-label={triggerAriaLabel}
            aria-expanded={open}
            disabled={disabled}
            className={cn('h-9 pointer-coarse:min-h-11 w-full justify-between', className)}
            ref={triggerRef}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate">
                {selectedModel ? selectedModel.name : placeholder}
              </span>
              {selectedCollectsData && <FreeModelDataIcon />}
            </span>
            <ChevronsUpDown className="ml-2 h-4 w-4 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className="p-0"
          align="start"
          style={{ width: triggerRef.current?.offsetWidth }}
        >
          {open && !disabled && (
            <ModelComboboxContent
              models={models}
              value={value}
              pinnedModel={pinnedModel}
              preferredModels={preferredModels}
              favorites={favorites === true}
              favoriteModels={favoriteModels}
              favoritesError={favoritesError}
              onRetryFavorites={refetchFavorites}
              addFavorite={addFavorite}
              removeFavorite={removeFavorite}
              onSelect={handleSelectModel}
              searchPlaceholder={searchPlaceholder}
              noResultsText={noResultsText}
              isLoading={isLoading}
              emptyStateText={emptyStateText}
              loadingText={loadingText}
            />
          )}
        </PopoverContent>
      </Popover>
      {!isCompact && helperText && <p className="text-muted-foreground text-xs">{helperText}</p>}
    </div>
  );
});

function FavoritesReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="text-destructive flex items-center justify-between gap-2 border-b px-3 py-2 text-xs">
      <span className="min-w-0">{message}</span>
      <button
        type="button"
        onClick={() => onRetry()}
        className="hover:text-foreground focus-visible:ring-ring shrink-0 underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
      >
        Try Again
      </button>
    </div>
  );
}

const PINNED_OPTION_HEIGHT = 44;
const LIST_VIEWPORT_HEIGHT = 256;
const EMPTY_SEARCH_INDEX: ReturnType<typeof createModelSearchIndex> = [];

type ModelComboboxContentProps = {
  models: ModelOption[];
  value?: string;
  pinnedModel?: ModelOption;
  preferredModels: ReadonlyArray<string>;
  favorites: boolean;
  favoriteModels: string[];
  favoritesError?: string | null;
  onRetryFavorites: () => void;
  addFavorite: (input: { model: string }) => void;
  removeFavorite: (input: { model: string }) => void;
  onSelect: (modelId: string) => void;
  searchPlaceholder: string;
  noResultsText: string;
  isLoading?: boolean;
  emptyStateText: string;
  loadingText: string;
};

function ModelComboboxContent({
  models,
  value,
  pinnedModel,
  preferredModels,
  favorites,
  favoriteModels,
  favoritesError,
  onRetryFavorites,
  addFavorite,
  removeFavorite,
  onSelect,
  searchPlaceholder,
  noResultsText,
  isLoading,
  emptyStateText,
  loadingText,
}: ModelComboboxContentProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const pendingStarFocusRef = useRef<string | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const [search, setSearch] = useState('');
  const [scrollTop, setScrollTop] = useState(0);

  // The disabled query still observes cached favorites; only an opted-in
  // picker may group or star them.
  const favoriteIds = useMemo(
    () => (favorites ? new Set(favoriteModels) : NO_FAVORITES),
    [favorites, favoriteModels]
  );
  const favoriteModelsRef = useRef(favoriteModels);
  favoriteModelsRef.current = favoriteModels;
  const addFavoriteRef = useRef(addFavorite);
  addFavoriteRef.current = addFavorite;
  const removeFavoriteRef = useRef(removeFavorite);
  removeFavoriteRef.current = removeFavorite;

  const searchIndex = useMemo(() => createModelSearchIndex(models), [models]);
  const groupingIndex = useMemo(
    () => createModelOptionGroupingIndex(searchIndex, preferredModels),
    [searchIndex, preferredModels]
  );
  const pinnedIndex = useMemo(
    () => (pinnedModel ? createModelSearchIndex([pinnedModel]) : EMPTY_SEARCH_INDEX),
    [pinnedModel]
  );
  const filteredIndex = useMemo(
    () => filterModelSearchIndex(searchIndex, search),
    [searchIndex, search]
  );
  const showPinned =
    pinnedModel !== undefined && filterModelSearchIndex(pinnedIndex, search).length > 0;
  const modelLayout = useMemo(() => {
    const groups = groupIndexedModelOptions(filteredIndex, groupingIndex, favoriteIds);
    return buildModelListLayout(groups);
  }, [filteredIndex, groupingIndex, favoriteIds]);
  const pinnedOffset = pinnedModel && showPinned ? PINNED_OPTION_HEIGHT : 0;
  const visibleRange = computeVirtualWindowRange(
    modelLayout.entries,
    Math.max(0, scrollTop - pinnedOffset),
    LIST_VIEWPORT_HEIGHT
  );
  const visibleEntries = modelLayout.entries.slice(visibleRange.start, visibleRange.end);
  const modelLayoutRef = useRef(modelLayout);
  modelLayoutRef.current = modelLayout;
  const pinnedOffsetRef = useRef(pinnedOffset);
  pinnedOffsetRef.current = pinnedOffset;
  const renderedRangeRef = useRef(visibleRange);
  renderedRangeRef.current = visibleRange;

  const handleSearchChange = useCallback((nextSearch: string) => {
    setSearch(nextSearch);
    if (scrollFrameRef.current !== null) {
      cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    }
    setScrollTop(0);
    listRef.current?.scrollTo({ top: 0 });
  }, []);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const handleScroll = () => {
      // Coalesce bursts of scroll events into one range check per frame.
      if (scrollFrameRef.current !== null) return;
      scrollFrameRef.current = requestAnimationFrame(() => {
        scrollFrameRef.current = null;
        const currentList = listRef.current;
        if (!currentList) return;
        const nextScrollTop = currentList.scrollTop;
        const { changed } = resolveModelListScrollWindow(
          modelLayoutRef.current.entries,
          nextScrollTop,
          LIST_VIEWPORT_HEIGHT,
          pinnedOffsetRef.current,
          renderedRangeRef.current
        );
        if (changed) setScrollTop(nextScrollTop);
      });
    };
    list.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      list.removeEventListener('scroll', handleScroll);
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = null;
      }
    };
  }, []);

  const handleToggleFavorite = useCallback((model: ModelOption) => {
    pendingStarFocusRef.current = model.id;
    const action = favoriteToggleAction(model, favoriteModelsRef.current);
    if (action.type === 'remove') {
      for (const id of action.models) removeFavoriteRef.current({ model: id });
    } else {
      addFavoriteRef.current({ model: action.model });
    }
  }, []);
  const onToggleFavorite = favorites ? handleToggleFavorite : undefined;

  // Toggling remounts the row into another group and drops focus to the body;
  // restore it to the same model's star, scrolling the row into the window
  // first when it moved out of view, or to the search input when the star is
  // gone (an unavailable model that was just un-favorited).
  useEffect(() => {
    const modelId = pendingStarFocusRef.current;
    if (!modelId) return;
    const list = listRef.current;
    if (!list) return;
    const entry = modelLayout.entries.find(
      candidate => candidate.type === 'option' && candidate.model.id === modelId
    );
    if (entry && entry.type === 'option') {
      const rowTop = entry.top + pinnedOffset;
      const viewportHeight = list.clientHeight || LIST_VIEWPORT_HEIGHT;
      const currentTop = list.scrollTop;
      if (rowTop < currentTop || rowTop + entry.height > currentTop + viewportHeight) {
        const maxScrollTop = Math.max(0, list.scrollHeight - viewportHeight);
        const nextTop = Math.max(
          0,
          Math.min(rowTop - Math.max(0, (viewportHeight - entry.height) / 2), maxScrollTop)
        );
        if (Math.abs(nextTop - currentTop) > 0.5) {
          list.scrollTop = nextTop;
          setScrollTop(nextTop);
          return;
        }
      }
    }
    const star = list.querySelector<HTMLButtonElement>(
      `button[data-model-id="${CSS.escape(modelId)}"]`
    );
    if (star) star.focus();
    else list.parentElement?.querySelector<HTMLInputElement>('[cmdk-input]')?.focus();
    pendingStarFocusRef.current = null;
  }, [favoriteIds, modelLayout, pinnedOffset, scrollTop]);

  return (
    <Command shouldFilter={false}>
      <CommandInput placeholder={searchPlaceholder} onValueChange={handleSearchChange} />
      {favorites && favoritesError && (
        <FavoritesReadError message={favoritesError} onRetry={onRetryFavorites} />
      )}
      {isLoading ? (
        <div className="text-muted-foreground py-6 text-center text-sm">{loadingText}</div>
      ) : models.length === 0 && !pinnedModel ? (
        <div className="text-muted-foreground py-6 text-center text-sm">{emptyStateText}</div>
      ) : !showPinned && modelLayout.entries.length === 0 ? (
        <div className="py-6 text-center text-sm">{noResultsText}</div>
      ) : null}
      <CommandList ref={listRef} className="max-h-64 overflow-auto">
        {pinnedModel && showPinned && (
          <PinnedModelOption
            model={pinnedModel}
            isSelected={pinnedModel.id === value}
            onSelect={onSelect}
          />
        )}
        {modelLayout.entries.length > 0 && (
          <div style={{ position: 'relative', height: modelLayout.totalHeight }}>
            {visibleEntries.map(entry =>
              entry.type === 'heading' ? (
                <div
                  key={entry.key}
                  role="presentation"
                  className="text-muted-foreground px-3 py-1.5 text-xs font-medium"
                  style={{
                    position: 'absolute',
                    top: entry.top,
                    left: 0,
                    right: 0,
                    height: entry.height,
                  }}
                >
                  {entry.heading}
                </div>
              ) : (
                <ModelOptionRow
                  key={entry.key}
                  model={entry.model}
                  keywords={entry.keywords}
                  searchText={entry.searchText}
                  isFavorite={entry.isFavorite}
                  isSelected={entry.model.id === value}
                  showFavorite={
                    onToggleFavorite !== undefined && (!entry.model.unavailable || entry.isFavorite)
                  }
                  top={entry.top}
                  onSelect={onSelect}
                  onToggleFavorite={onToggleFavorite}
                />
              )
            )}
          </div>
        )}
      </CommandList>
    </Command>
  );
}

function PinnedModelOption({
  model,
  isSelected,
  onSelect,
}: {
  model: ModelOption;
  isSelected: boolean;
  onSelect: (value: string) => void;
}) {
  return (
    <CommandGroup>
      <CommandItem
        key={model.id}
        value={`${model.name} ${model.id}`}
        onSelect={() => onSelect(model.id)}
        className="flex items-center gap-2"
      >
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate">{model.name}</span>
            {model.showGatewayMetadata !== false && <ModelMetadataBadges model={model} />}
          </div>
        </div>
        <Check
          className={cn('ml-auto h-4 w-4 shrink-0', isSelected ? 'opacity-100' : 'opacity-0')}
        />
      </CommandItem>
    </CommandGroup>
  );
}

const ModelOptionRow = memo(function ModelOptionRow({
  model,
  keywords,
  searchText,
  isFavorite,
  isSelected,
  showFavorite,
  top,
  onSelect,
  onToggleFavorite,
}: {
  model: ModelOption;
  keywords: string[];
  searchText: string;
  isFavorite: boolean;
  isSelected: boolean;
  showFavorite: boolean;
  top: number;
  onSelect: (value: string) => void;
  onToggleFavorite?: (model: ModelOption) => void;
}) {
  return (
    <CommandItem
      value={searchText}
      keywords={keywords}
      disabled={model.unavailable}
      onSelect={() => onSelect(model.id)}
      className="flex items-center gap-2"
      style={{
        position: 'absolute',
        top,
        left: 4,
        right: 4,
        height: MODEL_OPTION_ROW_HEIGHT,
      }}
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">{model.name}</span>
          {model.supportsVision === true && <RowIconHint icon={Image} label="Supports vision" />}
          {model.supportsReasoning === true && (
            <RowIconHint icon={Brain} label="Supports reasoning" />
          )}
          {model.showGatewayMetadata !== false && <ModelMetadataBadges model={model} />}
          {model.unavailable && (
            <span className="border-border bg-muted text-muted-foreground inline-flex shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium">
              Unavailable
            </span>
          )}
        </div>
        <span className="text-muted-foreground truncate text-xs">
          {model.displayId ?? model.id}
        </span>
      </div>
      <Check className={cn('ml-auto h-4 w-4 shrink-0', isSelected ? 'opacity-100' : 'opacity-0')} />
      {showFavorite && onToggleFavorite && (
        <FavoriteStar model={model} isFavorite={isFavorite} onToggle={onToggleFavorite} />
      )}
    </CommandItem>
  );
});

function FavoriteStar({
  model,
  isFavorite,
  onToggle,
}: {
  model: ModelOption;
  isFavorite: boolean;
  onToggle: (model: ModelOption) => void;
}) {
  const label = isFavorite
    ? `Remove ${model.name} from favorites`
    : `Add ${model.name} to favorites`;
  return (
    <button
      type="button"
      data-model-id={model.id}
      aria-label={label}
      aria-pressed={isFavorite}
      title={label}
      onClick={event => {
        event.stopPropagation();
        event.preventDefault();
        onToggle(model);
      }}
      onPointerDown={event => event.stopPropagation()}
      onKeyDown={event => {
        // cmdk's root handler turns a bubbled Enter into a row selection;
        // the button's own default action must fire the toggle instead.
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      }}
      className={cn(
        // pointer-events-auto keeps the star tappable on unavailable rows,
        // which cmdk renders with pointer-events-none.
        'focus-visible:ring-ring pointer-events-auto relative inline-flex shrink-0 items-center rounded-sm p-0.5 outline-none before:absolute before:-inset-2 focus-visible:ring-2 [@media(any-pointer:coarse)]:before:-inset-3',
        isFavorite ? 'text-primary' : 'text-muted-foreground hover:text-foreground'
      )}
    >
      <Star className={cn('h-4 w-4', isFavorite && 'fill-current')} />
    </button>
  );
}

/**
 * Row-level icon hint used in the model list. Options can number in the
 * hundreds (a CLI's full connected-provider catalog), and Radix's Tooltip
 * mounts a Portal-backed component tree per instance, so using it here makes
 * opening the list itself slow. A native `title` gives the same hover text
 * for a single lightweight span.
 */
function RowIconHint({ icon: Icon, label }: { icon: typeof Image; label: string }) {
  return (
    <span title={label} aria-label={label} className="inline-flex shrink-0 items-center">
      <Icon className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
    </span>
  );
}

function FreeModelDataIcon({ compact = false }: { compact?: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          aria-label={FREE_MODEL_DATA_LABEL}
          className="inline-flex shrink-0 items-center rounded-sm text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          role="img"
          tabIndex={0}
        >
          <BookOpenCheck className={compact ? 'h-3 w-3' : 'h-3.5 w-3.5'} />
        </span>
      </TooltipTrigger>
      <TooltipContent>{getFreeModelDataTooltip()}</TooltipContent>
    </Tooltip>
  );
}

function ModelMetadataBadges({ model }: { model: ModelOption }) {
  const { free, byok, collectsData } = modelDataDisclosureBadges(model);

  if (!free && !byok && !collectsData) return null;

  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {free && (
        <span className="inline-flex shrink-0 items-center rounded-full bg-green-500/20 px-1.5 py-0.5 text-[10px] font-medium text-green-400 ring-1 ring-green-500/20">
          {FREE_MODEL_FREE_LABEL}
        </span>
      )}
      {byok && (
        <span className="bg-muted text-muted-foreground ring-border inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium ring-1">
          {BYOK_MODEL_LABEL}
        </span>
      )}
      {collectsData && (
        <span
          title={getFreeModelDataTooltip()}
          aria-label={FREE_MODEL_DATA_LABEL}
          className="inline-flex shrink-0 items-center rounded-sm text-foreground"
        >
          <BookOpenCheck className="h-3 w-3" />
        </span>
      )}
    </span>
  );
}
