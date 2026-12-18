/* eslint-disable max-lines */
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronsUpDown, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  CSSProperties,
  FocusEvent as ReactFocusEvent,
  JSX,
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
} from 'react';
import type { SignedInAccount } from '@/src/shared/account-credential';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';
import {
  buildExtensionModelPickerRows,
  isGatewayModelId,
  modelRowDisplayId,
} from '@/src/shared/model-picker-rows';
import type { ExtensionModelPickerRow } from '@/src/shared/model-picker-rows';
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

type RowFocusPart = 'model' | 'star';

interface RowFocusTarget {
  index: number;
  part: RowFocusPart;
}

interface PendingFocusTarget {
  part: RowFocusPart;
  rowKey: string;
}

const estimateRowSize = (): number => ROW_ESTIMATE_HEIGHT;
const measureRowElement = (element: HTMLElement): number => {
  const { height } = element.getBoundingClientRect();
  return height > 0 ? height : ROW_ESTIMATE_HEIGHT;
};
const getListContainerStyle = (height: number): CSSProperties => ({
  height: `${height}px`,
});
const getVirtualRowStyle = (start: number, scrollMargin: number): CSSProperties => ({
  left: 0,
  position: 'absolute',
  top: 0,
  transform: `translateY(${start - scrollMargin}px)`,
  width: '100%',
});
const rowHasFocusableStar = (
  row: ExtensionModelPickerRow,
  status: ModelPreferencesStatus
): boolean =>
  row.type === 'model' &&
  status !== 'loading' &&
  status !== 'terminal' &&
  isGatewayModelId(row.model.id);
const normalizeRowFocusPart = (
  row: ExtensionModelPickerRow,
  part: RowFocusPart,
  status: ModelPreferencesStatus
): RowFocusPart => (part === 'star' && rowHasFocusableStar(row, status) ? 'star' : 'model');
const getRowFocusPart = (target: EventTarget | null): RowFocusPart =>
  target instanceof Element && target.closest('[data-model-star]') !== null ? 'star' : 'model';
const findRowButton = (rowElement: HTMLElement, part: RowFocusPart): HTMLElement | null =>
  rowElement.querySelector<HTMLElement>(
    part === 'star' ? 'button[data-model-star]' : 'button[data-model-id]'
  );
const findAdjacentRowFocusTarget = ({
  direction,
  part,
  rows,
  rowIndex,
  status,
}: {
  readonly direction: -1 | 1;
  readonly part: RowFocusPart;
  readonly rows: readonly ExtensionModelPickerRow[];
  readonly rowIndex: number;
  readonly status: ModelPreferencesStatus;
}): RowFocusTarget | null => {
  if (direction === 1) {
    const row = rows[rowIndex];
    if (
      part === 'model' &&
      row !== undefined &&
      row.type === 'model' &&
      rowHasFocusableStar(row, status)
    ) {
      return { index: rowIndex, part: 'star' };
    }

    for (let index = rowIndex + 1; index < rows.length; index++) {
      if (rows[index]?.type === 'model') {
        return { index, part: 'model' };
      }
    }

    return null;
  }

  if (part === 'star') {
    return { index: rowIndex, part: 'model' };
  }

  for (let index = rowIndex - 1; index >= 0; index--) {
    const row = rows[index];
    if (row?.type === 'model') {
      return { index, part: rowHasFocusableStar(row, status) ? 'star' : 'model' };
    }
  }

  return null;
};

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
  stickyChromeRef,
  toggleError,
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
  readonly stickyChromeRef: RefObject<HTMLDivElement | null>;
  readonly toggleError: boolean;
}): JSX.Element => {
  const rows = useMemo(
    () => buildExtensionModelPickerRows({ favoriteIds, models, search }),
    [favoriteIds, models, search]
  );
  const [scrollMargin, setScrollMargin] = useState(0);
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<PendingFocusTarget | null>(null);
  const lastFocusedRowRef = useRef<(RowFocusTarget & { rowKey: string }) | null>(null);
  const getItemKey = useCallback((index: number) => rows[index]?.key ?? index, [rows]);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLElement>({
    count: rows.length,
    estimateSize: estimateRowSize,
    getItemKey,
    getScrollElement: () => scrollElement,
    measureElement: measureRowElement,
    overscan: ROW_OVERSCAN,
    scrollMargin,
  });
  const trimmedSearch = search.trim();
  const selectedIndex = useMemo(
    () =>
      model === '' || trimmedSearch.length > 0
        ? -1
        : rows.findIndex(row => row.type === 'model' && row.model.id === model),
    [model, rows, trimmedSearch]
  );
  const previousSearchRef = useRef(search);
  const didScrollToSelectedRef = useRef(false);
  const virtualItems = virtualizer.getVirtualItems();
  const selectedMounted = virtualItems.some(virtualItem => virtualItem.index === selectedIndex);
  const firstMountedIndex = virtualItems[0]?.index ?? -1;
  const lastMountedIndex = virtualItems.at(-1)?.index ?? -1;

  const measureScrollMargin = useCallback((): void => {
    const listElement = listContainerRef.current;
    if (scrollElement === null || listElement === null) {
      return;
    }

    const nextScrollMargin = Math.max(
      0,
      listElement.getBoundingClientRect().top -
        scrollElement.getBoundingClientRect().top +
        scrollElement.scrollTop
    );
    setScrollMargin(current => (current === nextScrollMargin ? current : nextScrollMargin));
  }, [scrollElement]);

  useLayoutEffect(() => {
    measureScrollMargin();

    if (scrollElement === null) {
      return;
    }

    const ResizeObserverConstructor = scrollElement.ownerDocument.defaultView?.ResizeObserver;
    if (ResizeObserverConstructor === undefined) {
      return;
    }

    const observer = new ResizeObserverConstructor(() => {
      measureScrollMargin();
    });
    observer.observe(scrollElement);
    for (const child of scrollElement.children) {
      observer.observe(child);
    }
    if (listContainerRef.current !== null) {
      observer.observe(listContainerRef.current);
    }

    return () => {
      observer.disconnect();
    };
  }, [measureScrollMargin, rows.length, scrollElement, status, toggleError]);

  const findMountedRowElement = useCallback((rowIndex: number): HTMLElement | null => {
    const container = listContainerRef.current;
    if (container === null) {
      return null;
    }

    for (const element of container.querySelectorAll<HTMLElement>('[data-index]')) {
      if (Number(element.dataset['index']) === rowIndex) {
        return element;
      }
    }

    return null;
  }, []);

  const focusRowTarget = useCallback(
    (target: RowFocusTarget): void => {
      const row = rows[target.index];
      if (row === undefined || row.type !== 'model') {
        return;
      }

      const part = normalizeRowFocusPart(row, target.part, status);
      const rowElement = findMountedRowElement(target.index);
      const button = rowElement === null ? null : findRowButton(rowElement, part);

      if (button !== null) {
        pendingFocusRef.current = null;
        button.focus();
        virtualizer.scrollToIndex(target.index, { align: 'auto' });
        return;
      }

      pendingFocusRef.current = { part, rowKey: row.key };
      virtualizer.scrollToIndex(target.index, { align: 'auto' });
    },
    [findMountedRowElement, rows, status, virtualizer]
  );

  useEffect(() => {
    if (previousSearchRef.current === search) {
      return;
    }

    previousSearchRef.current = search;
    pendingFocusRef.current = null;

    if (scrollElement !== null) {
      scrollElement.scrollTop = 0;
    }

    virtualizer.scrollToOffset(0);
  }, [scrollElement, search, virtualizer]);

  useLayoutEffect(() => {
    if (
      scrollElement === null ||
      didScrollToSelectedRef.current ||
      selectedIndex < 0 ||
      search.trim().length > 0
    ) {
      return;
    }

    const rowElement = findMountedRowElement(selectedIndex);
    if (rowElement === null) {
      if (!selectedMounted) {
        virtualizer.scrollToIndex(selectedIndex, { align: 'center' });
      }

      return;
    }

    didScrollToSelectedRef.current = true;
    const rowRect = rowElement.getBoundingClientRect();
    const scrollRect = scrollElement.getBoundingClientRect();

    if (rowRect.height > 0 && scrollRect.height > 0) {
      scrollElement.scrollTop +=
        rowRect.top - scrollRect.top - (scrollRect.height - rowRect.height) / 2;
      return;
    }

    virtualizer.scrollToIndex(selectedIndex, { align: 'center' });
  }, [findMountedRowElement, scrollElement, search, selectedIndex, selectedMounted, virtualizer]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null) {
      return;
    }

    const active = document.activeElement;
    const container = listContainerRef.current;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      container !== null &&
      !container.contains(active)
    ) {
      pendingFocusRef.current = null;
      return;
    }

    const pendingIndex = rows.findIndex(row => row.key === pending.rowKey);
    const row = pendingIndex === -1 ? undefined : rows[pendingIndex];
    if (row === undefined || row.type !== 'model') {
      pendingFocusRef.current = null;
      return;
    }

    const part = normalizeRowFocusPart(row, pending.part, status);
    const rowElement = findMountedRowElement(pendingIndex);
    if (rowElement === null) {
      if (pendingIndex < firstMountedIndex || pendingIndex > lastMountedIndex) {
        virtualizer.scrollToIndex(pendingIndex, { align: 'auto' });
      }
      return;
    }

    const button = findRowButton(rowElement, part);
    if (button === null) {
      pendingFocusRef.current = null;
      return;
    }

    pendingFocusRef.current = null;
    button.focus();
  }, [findMountedRowElement, firstMountedIndex, lastMountedIndex, rows, status, virtualizer]);

  useEffect(() => {
    if (pendingFocusRef.current !== null || scrollElement === null) {
      return;
    }

    const lastFocused = lastFocusedRowRef.current;
    if (lastFocused === null) {
      return;
    }

    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== scrollElement &&
      scrollElement.contains(active)
    ) {
      return;
    }

    const container = listContainerRef.current;
    if (container === null) {
      return;
    }

    const mountedModelRows: { element: HTMLElement; index: number }[] = [];
    for (const element of container.querySelectorAll<HTMLElement>('[data-index]')) {
      const index = Number(element.dataset['index']);
      if (rows[index]?.type === 'model') {
        mountedModelRows.push({ element, index });
      }
    }

    const scrollRect = scrollElement.getBoundingClientRect();
    // The sticky header and search wrapper paint over the top of the scroll viewport.
    const chromeRect = stickyChromeRef.current?.getBoundingClientRect();
    const visibleTop = Math.max(
      scrollRect.top,
      chromeRect !== undefined && chromeRect.height > 0
        ? chromeRect.bottom
        : scrollRect.top + scrollMargin
    );
    const visibleModelRows: { element: HTMLElement; index: number }[] = [];
    let hasMeasuredRows = false;
    for (const mountedModelRow of mountedModelRows) {
      const rect = mountedModelRow.element.getBoundingClientRect();
      if (rect.height > 0) {
        hasMeasuredRows = true;
        if (scrollRect.height > 0 && rect.top >= visibleTop && rect.bottom <= scrollRect.bottom) {
          visibleModelRows.push(mountedModelRow);
        }
      }
    }

    const usesMeasuredViewport = scrollRect.height > 0 && hasMeasuredRows;
    const shouldRevealSelectedRow = usesMeasuredViewport && visibleModelRows.length === 0;
    const candidateRows =
      usesMeasuredViewport && visibleModelRows.length > 0 ? visibleModelRows : mountedModelRows;
    const matchingRow = candidateRows.find(({ index }) => rows[index]?.key === lastFocused.rowKey);
    const nearestRow =
      matchingRow ??
      candidateRows.reduce<{ element: HTMLElement; index: number } | null>((nearest, row) => {
        if (nearest === null) {
          return row;
        }

        return Math.abs(row.index - lastFocused.index) < Math.abs(nearest.index - lastFocused.index)
          ? row
          : nearest;
      }, null);

    if (nearestRow === null) {
      return;
    }

    const row = rows[nearestRow.index];
    if (row === undefined || row.type !== 'model') {
      return;
    }

    const part = normalizeRowFocusPart(row, lastFocused.part, status);
    const button = findRowButton(nearestRow.element, part);
    if (button === null) {
      return;
    }

    lastFocusedRowRef.current = { index: nearestRow.index, part, rowKey: row.key };
    button.focus({ preventScroll: !shouldRevealSelectedRow });
  }, [
    firstMountedIndex,
    lastMountedIndex,
    rows,
    scrollMargin,
    scrollElement,
    status,
    stickyChromeRef,
  ]);

  const handleListFocus = (event: ReactFocusEvent<HTMLDivElement>): void => {
    const { target } = event;
    if (!(target instanceof Element)) {
      return;
    }

    const rowElement = target.closest<HTMLElement>('[data-index]');
    if (rowElement === null) {
      return;
    }

    const rowIndex = Number(rowElement.dataset['index']);
    const row = rows[rowIndex];
    if (row === undefined || row.type !== 'model') {
      return;
    }

    pendingFocusRef.current = null;
    lastFocusedRowRef.current = {
      index: rowIndex,
      part: getRowFocusPart(target),
      rowKey: row.key,
    };
  };

  const handleListBlur = (event: ReactFocusEvent<HTMLDivElement>): void => {
    const { relatedTarget } = event;
    if (relatedTarget instanceof Node) {
      if (!event.currentTarget.contains(relatedTarget)) {
        lastFocusedRowRef.current = null;
        pendingFocusRef.current = null;
      }
      return;
    }

    if (pendingFocusRef.current === null) {
      lastFocusedRowRef.current = null;
    }
  };

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Tab' || event.defaultPrevented) {
      return;
    }

    const { target } = event;
    if (!(target instanceof Element)) {
      return;
    }

    const rowElement = target.closest<HTMLElement>('[data-index]');
    if (rowElement === null || !event.currentTarget.contains(rowElement)) {
      return;
    }

    const rowIndex = Number(rowElement.dataset['index']);
    const row = rows[rowIndex];
    if (row === undefined || row.type !== 'model') {
      return;
    }

    const nextTarget = findAdjacentRowFocusTarget({
      direction: event.shiftKey ? -1 : 1,
      part: getRowFocusPart(target),
      rowIndex,
      rows,
      status,
    });
    if (nextTarget === null) {
      return;
    }

    event.preventDefault();
    focusRowTarget(nextTarget);
  };

  const isEmptySearch = rows.length === 0 && search.trim().length > 0;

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
        <div
          className="relative w-full"
          onBlur={handleListBlur}
          onFocus={handleListFocus}
          onKeyDown={handleListKeyDown}
          ref={listContainerRef}
          role="presentation"
          style={getListContainerStyle(virtualizer.getTotalSize())}
        >
          <div aria-label="Models" role="group">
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
                    style={getVirtualRowStyle(virtualRow.start, scrollMargin)}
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
                  style={getVirtualRowStyle(virtualRow.start, scrollMargin)}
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
  const stickyChromeRef = useRef<HTMLDivElement | null>(null);
  const { favorites, refetch, status, toggleError, toggleFavorite } = useModelPreferences({
    auth,
    enabled: hasOpened,
    organizationId,
  });

  const selectedOption = useMemo(
    () => (model === '' ? undefined : modelOptions.find(option => option.id === model)),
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
          <div
            className="sticky top-14 z-10 border-b border-border bg-surface-background px-3 py-3"
            ref={stickyChromeRef}
          >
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
            stickyChromeRef={stickyChromeRef}
            toggleError={toggleError}
          />
        </div>
      ) : null}
    </div>
  );
};
