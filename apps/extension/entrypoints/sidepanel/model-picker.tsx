/* eslint-disable max-lines */
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronsUpDown, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, JSX } from 'react';
import type { SignedInAccount } from '@/src/shared/account-credential';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';
import {
  buildExtensionModelPickerRows,
  isGatewayModelId,
  modelRowDisplayId,
} from '@/src/shared/model-picker-rows';
import type { ModelPreferencesStatus } from './model-preferences-state';
import { ModelPickerModelRow } from './model-picker-row';
import { useModelPreferences } from './use-model-preferences';
import { useModalDialog } from './use-dismiss';

const triggerClassName =
  'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border border-border-strong bg-input-bg px-2 type-label text-foreground outline-none transition focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background disabled:cursor-not-allowed disabled:text-foreground-subtle';

const secondaryButtonClassName =
  'h-8 shrink-0 rounded-md border border-border bg-surface-overlay px-2 type-label text-foreground-on-secondary outline-none transition hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background';

const ROW_ESTIMATE_HEIGHT = 48;
const ROW_OVERSCAN = 5;
const STICKY_HEADER_HEIGHT = 56;
const STICKY_SEARCH_HEIGHT = 60;
const LIST_SCROLL_MARGIN = STICKY_HEADER_HEIGHT + STICKY_SEARCH_HEIGHT;

const estimateRowSize = (): number => ROW_ESTIMATE_HEIGHT;
const measureRowElement = (element: HTMLElement): number => {
  const { height } = element.getBoundingClientRect();
  return height > 0 ? height : ROW_ESTIMATE_HEIGHT;
};
const getListContainerStyle = (height: number): CSSProperties => ({
  height: `${height}px`,
});
const getVirtualRowStyle = (start: number): CSSProperties => ({
  left: 0,
  position: 'absolute',
  top: 0,
  transform: `translateY(${start - LIST_SCROLL_MARGIN}px)`,
  width: '100%',
});

const VirtualizedModelList = ({
  favoriteIds,
  model,
  models,
  onClearSearch,
  onSelect,
  onToggleFavorite,
  scrollElement,
  search,
  status,
}: {
  readonly favoriteIds: ReadonlySet<string>;
  readonly model: string;
  readonly models: readonly KiloGatewayModelOption[];
  readonly onClearSearch: () => void;
  readonly onSelect: (modelId: string) => void;
  readonly onToggleFavorite: (model: KiloGatewayModelOption) => void;
  readonly scrollElement: HTMLDivElement | null;
  readonly search: string;
  readonly status: ModelPreferencesStatus;
}): JSX.Element => {
  const rows = useMemo(
    () => buildExtensionModelPickerRows({ favoriteIds, models, search }),
    [favoriteIds, models, search]
  );
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLElement>({
    count: rows.length,
    estimateSize: estimateRowSize,
    getItemKey: (index: number) => rows[index]?.key ?? index,
    getScrollElement: () => scrollElement,
    measureElement: measureRowElement,
    overscan: ROW_OVERSCAN,
    scrollMargin: LIST_SCROLL_MARGIN,
  });
  const selectedIndex = useMemo(
    () => rows.findIndex(row => row.type === 'model' && row.model.id === model),
    [model, rows]
  );
  const previousSearchRef = useRef(search);
  const didScrollToSelectedRef = useRef(false);

  useEffect(() => {
    if (previousSearchRef.current === search) {
      return;
    }

    previousSearchRef.current = search;

    if (scrollElement !== null) {
      scrollElement.scrollTop = 0;
    }

    virtualizer.scrollToOffset(0);
  }, [scrollElement, search, virtualizer]);

  useEffect(() => {
    if (
      scrollElement === null ||
      didScrollToSelectedRef.current ||
      selectedIndex < 0 ||
      search.trim().length > 0
    ) {
      return;
    }

    didScrollToSelectedRef.current = true;
    virtualizer.scrollToIndex(selectedIndex, { align: 'center' });
  }, [scrollElement, search, selectedIndex, virtualizer]);

  const isEmptySearch = rows.length === 0 && search.trim().length > 0;
  const virtualItems = virtualizer.getVirtualItems();

  return (
    <div className="px-2 py-2">
      {isEmptySearch ? (
        <div className="grid gap-3 px-2 py-8 text-center">
          <p className="type-body text-foreground-muted">No models match &quot;{search}&quot;.</p>
          <button
            className={`${secondaryButtonClassName} mx-auto`}
            onClick={onClearSearch}
            type="button"
          >
            Clear search
          </button>
        </div>
      ) : (
        <div className="relative w-full" style={getListContainerStyle(virtualizer.getTotalSize())}>
          {virtualItems.map(virtualRow => {
            const row = rows[virtualRow.index];

            if (row === undefined) {
              return null;
            }

            if (row.type === 'header') {
              return (
                <p
                  className="type-eyebrow px-3 pb-1 pt-3 text-foreground-muted"
                  data-index={virtualRow.index}
                  key={row.key}
                  ref={virtualizer.measureElement}
                  style={getVirtualRowStyle(virtualRow.start)}
                >
                  {row.title}
                </p>
              );
            }

            const isSelected = row.model.id === model;

            return (
              <div
                data-index={virtualRow.index}
                key={row.key}
                ref={virtualizer.measureElement}
                style={getVirtualRowStyle(virtualRow.start)}
              >
                <ModelPickerModelRow
                  isFavorite={row.isFavorite}
                  isSelected={isSelected}
                  model={row.model}
                  onSelect={onSelect}
                  onToggleFavorite={onToggleFavorite}
                  // Favorites are stored per gateway model id; a CLI row has none.
                  showStar={status !== 'terminal' && isGatewayModelId(row.model.id)}
                  starDisabled={status === 'loading'}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const ModelPicker = ({
  auth,
  disabled,
  model,
  modelOptions,
  onModelChange,
  organizationId,
}: {
  readonly auth: SignedInAccount;
  readonly disabled: boolean;
  readonly model: string;
  readonly modelOptions: readonly KiloGatewayModelOption[];
  readonly onModelChange: (modelId: string) => void;
  readonly organizationId: string | undefined;
}): JSX.Element => {
  const [isOpen, setIsOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  const [search, setSearch] = useState('');
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const { favorites, refetch, status, toggleError, toggleFavorite } = useModelPreferences({
    auth,
    enabled: hasOpened,
    organizationId,
  });

  const selectedOption = useMemo(
    () => modelOptions.find(option => option.id === model),
    [model, modelOptions]
  );
  // Always show the conversation's own model: its name when the catalog has it, its raw id
  // While the catalog is missing or stale. 'Loading models...' means no model is stored yet.
  const triggerLabel =
    selectedOption?.name ?? (model === '' ? 'Loading models...' : modelRowDisplayId(model));

  const closeOverlay = useCallback((): void => {
    setIsOpen(false);
    setSearch('');
  }, []);
  const clearSearch = useCallback((): void => {
    setSearch('');
  }, []);
  const handleSelect = useCallback(
    (modelId: string): void => {
      onModelChange(modelId);
      closeOverlay();
    },
    [closeOverlay, onModelChange]
  );
  const dialogRef = useModalDialog({ onClose: closeOverlay, open: isOpen });
  const setDialogRef = useCallback(
    (node: HTMLDivElement | null): void => {
      dialogRef.current = node;
      setScrollElement(node);
    },
    [dialogRef]
  );

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    searchInputRef.current?.focus({ preventScroll: true });
  }, [isOpen]);

  return (
    <div className="relative flex min-w-0 flex-1">
      <button
        aria-label="Model"
        className={triggerClassName}
        data-model-id={model === '' ? undefined : model}
        disabled={disabled}
        onClick={() => {
          if (disabled) {
            return;
          }

          setHasOpened(true);
          setSearch('');
          setIsOpen(true);
        }}
        type="button"
      >
        <span className="min-w-0 flex-1 truncate text-left">{triggerLabel}</span>
        <ChevronsUpDown aria-hidden="true" className="size-3.5 shrink-0 text-foreground-muted" />
      </button>

      {isOpen ? (
        <div
          aria-label="Select model"
          aria-modal="true"
          className="agent-conversation-scrollbar fixed inset-0 z-30 flex flex-col overflow-y-auto bg-surface-background"
          ref={setDialogRef}
          role="dialog"
          tabIndex={-1}
        >
          <div className="sticky top-0 z-10 flex h-14 shrink-0 items-center justify-between border-b border-border bg-surface-raised px-4">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-foreground">Select model</p>
              <p className="type-label text-foreground-muted">Search and favorites</p>
            </div>
            <button
              aria-label="Close model picker"
              className="flex size-8 items-center justify-center rounded-md border border-border bg-surface-overlay text-foreground-on-secondary transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background"
              onClick={closeOverlay}
              type="button"
            >
              <X aria-hidden="true" className="size-4" />
            </button>
          </div>

          {/* Pinned under the h-14 header so search stays visible while the model
              list scrolls beneath it; the background hides rows passing under. */}
          <div className="sticky top-14 z-10 border-b border-border bg-surface-background px-3 py-3">
            <input
              aria-label="Search models"
              className="h-9 w-full rounded-md border border-border-strong bg-input-bg px-3 type-label text-foreground outline-none transition placeholder:text-foreground-subtle focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background"
              onChange={event => {
                setSearch(event.currentTarget.value);
              }}
              placeholder="Search models..."
              ref={searchInputRef}
              type="search"
              value={search}
            />
          </div>

          {status === 'retryable' ? (
            <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
              <p className="type-label text-status-red-400">Couldn&apos;t load favorites.</p>
              <button
                className={secondaryButtonClassName}
                onClick={() => {
                  void refetch();
                }}
                type="button"
              >
                Retry
              </button>
            </div>
          ) : null}

          {status === 'terminal' ? (
            <p className="border-b border-border px-4 py-2 type-label text-foreground-muted">
              Favorites aren&apos;t available here.
            </p>
          ) : null}

          {toggleError ? (
            <p className="border-b border-border px-4 py-2 type-label text-status-red-400">
              Couldn&apos;t update favorites.
            </p>
          ) : null}

          <VirtualizedModelList
            favoriteIds={favorites}
            model={model}
            models={modelOptions}
            onClearSearch={clearSearch}
            onSelect={handleSelect}
            onToggleFavorite={toggleFavorite}
            scrollElement={scrollElement}
            search={search}
            status={status}
          />
        </div>
      ) : null}
    </div>
  );
};
