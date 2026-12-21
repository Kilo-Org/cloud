/* eslint-disable capitalized-comments, id-length, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, jest/no-conditional-expect, jest/no-conditional-in-test, max-lines, no-unused-expressions, sort-keys, vitest/max-expects, vitest/prefer-import-in-mock, vitest/prefer-called-times -- test fixture constraints */
/* eslint-disable import/first */
// @vitest-environment jsdom

import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type { SignedInAccount } from '@/src/shared/account-credential';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';
import type { buildExtensionModelPickerRows as BuildExtensionModelPickerRows } from '@/src/shared/model-picker-rows';
import { ModelPicker } from './model-picker';
import { useModelPreferences } from './use-model-preferences';

class ResizeObserverStub implements ResizeObserver {
  disconnect(): void {}
  observe(): void {}
  unobserve(): void {}
}

if (!('ResizeObserver' in globalThis)) {
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: ResizeObserverStub,
    writable: true,
  });
}

const buildRowsSpy = vi.hoisted(() => vi.fn());
const rowReadCounts = vi.hoisted(() => ({ key: 0, model: 0 }));

vi.mock('./use-model-preferences', () => ({
  useModelPreferences: vi.fn(),
}));

vi.mock('@/src/shared/model-picker-rows', async importOriginal => {
  const actual = await importOriginal<{
    buildExtensionModelPickerRows: typeof BuildExtensionModelPickerRows;
  }>();
  return {
    ...actual,
    buildExtensionModelPickerRows: (
      ...args: Parameters<typeof actual.buildExtensionModelPickerRows>
    ) => {
      buildRowsSpy(...args);
      const rows = actual.buildExtensionModelPickerRows(...args);
      for (const row of rows) {
        const { key } = row;
        Object.defineProperty(row, 'key', {
          configurable: true,
          enumerable: true,
          get: () => {
            rowReadCounts.key += 1;
            return key;
          },
        });
        if (row.type === 'model') {
          const { model } = row;
          Object.defineProperty(row, 'model', {
            configurable: true,
            enumerable: true,
            get: () => {
              rowReadCounts.model += 1;
              return model;
            },
          });
        }
      }
      return rows;
    },
  };
});

const auth: SignedInAccount = { email: 'user@kilo.ai', identity: 'uts:grant-1' };

const gatewayModel = (id: string, name: string, isPreferred = false): KiloGatewayModelOption => ({
  id,
  isPreferred,
  name,
  variants: [],
});

const mockUseModelPreferences = vi.mocked(useModelPreferences);

const modelPickerElement = ({
  disabled = false,
  model,
  modelOptions,
}: {
  readonly disabled?: boolean;
  readonly model: string;
  readonly modelOptions: readonly KiloGatewayModelOption[];
}) =>
  createElement(ModelPicker, {
    auth,
    disabled,
    model,
    modelOptions,
    onModelChange: vi.fn(),
    organizationId: undefined,
  });

const renderModelPicker = (props: {
  readonly disabled?: boolean;
  readonly model: string;
  readonly modelOptions: readonly KiloGatewayModelOption[];
}) => render(modelPickerElement(props));

describe('model picker stored-model display', () => {
  beforeEach(() => {
    mockUseModelPreferences.mockReturnValue({
      favorites: new Set<string>(),
      lastSelected: null,
      refetch: vi.fn(),
      status: 'ready',
      toggleError: false,
      toggleFavorite: vi.fn(),
    });
  });

  it('shows the stored model id while the catalog is empty', () => {
    const { getByLabelText } = renderModelPicker({
      model: 'anthropic/claude-sonnet-4',
      modelOptions: [],
    });

    const trigger = getByLabelText('Model');
    if (trigger instanceof HTMLButtonElement) {
      expect(trigger.textContent).toContain('anthropic/claude-sonnet-4');
      expect(trigger.dataset['modelId']).toBe('anthropic/claude-sonnet-4');
    }
  });

  it('shows Loading models... with no stored model and no catalog', () => {
    const { getByLabelText } = renderModelPicker({ model: '', modelOptions: [] });

    const trigger = getByLabelText('Model');
    if (trigger instanceof HTMLButtonElement) {
      expect(trigger.textContent).toContain('Loading models...');
      expect(trigger.dataset['modelId']).toBeUndefined();
    }
  });

  it('shows Loading models... with a populated catalog without reading option ids', () => {
    let idReads = 0;
    const modelOptions = Array.from({ length: 40 }, (_, index) => {
      const option = gatewayModel(`org/model-${index}`, `Model ${index}`);
      const { id } = option;
      Object.defineProperty(option, 'id', {
        configurable: true,
        enumerable: true,
        get: () => {
          idReads += 1;
          return id;
        },
      });
      return option;
    });

    const { getByLabelText } = renderModelPicker({ model: '', modelOptions });

    const trigger = getByLabelText('Model');
    if (trigger instanceof HTMLButtonElement) {
      expect(trigger.textContent).toContain('Loading models...');
      expect(trigger.dataset['modelId']).toBeUndefined();
    }

    expect(idReads).toBe(0);
  });

  it('shows the catalog name when the catalog contains the stored model', () => {
    const { getByLabelText } = renderModelPicker({
      model: 'anthropic/claude-sonnet-4',
      modelOptions: [gatewayModel('anthropic/claude-sonnet-4', 'Claude Sonnet 4')],
    });

    const trigger = getByLabelText('Model');
    if (trigger instanceof HTMLButtonElement) {
      expect(trigger.textContent).toContain('Claude Sonnet 4');
      expect(trigger.textContent).not.toContain('anthropic/claude-sonnet-4');
    }
  });

  it('keeps the stored id when the catalog misses the stored model', () => {
    const { getByLabelText } = renderModelPicker({
      model: 'anthropic/claude-sonnet-4',
      modelOptions: [gatewayModel('other/alpha', 'Other Alpha', true)],
    });

    const trigger = getByLabelText('Model');
    if (trigger instanceof HTMLButtonElement) {
      expect(trigger.textContent).toContain('anthropic/claude-sonnet-4');
      expect(trigger.textContent).not.toContain('Other Alpha');
    }
  });

  it('stays closed when disabled', () => {
    const { getByLabelText, queryByRole } = renderModelPicker({
      disabled: true,
      model: 'anthropic/claude-sonnet-4',
      modelOptions: [],
    });

    const trigger = getByLabelText('Model');
    if (trigger instanceof HTMLButtonElement) {
      expect(trigger.disabled).toBe(true);
      fireEvent.click(trigger);
    }

    expect(queryByRole('dialog', { name: 'Select model' })).toBeNull();
  });
});

describe('model picker pinned search bar', () => {
  beforeEach(() => {
    // jsdom implements no layout and defines no scrollIntoView to spy on.
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    mockUseModelPreferences.mockReturnValue({
      favorites: new Set<string>(),
      lastSelected: null,
      refetch: vi.fn(),
      status: 'ready',
      toggleError: false,
      toggleFavorite: vi.fn(),
    });
  });

  const longCatalog = Array.from({ length: 60 }, (_, index) =>
    gatewayModel(`org/model-${index}`, `Model ${index}`)
  );

  const openPicker = (): ReturnType<typeof renderModelPicker> => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: longCatalog });
    fireEvent.click(view.getByLabelText('Model'));
    return view;
  };

  it('pins the search bar under the header so it stays visible while the list scrolls', () => {
    const { getByLabelText } = openPicker();

    const search = getByLabelText('Search models');
    // jsdom has no layout engine, so the pin contract is the sticky positioning
    // of the search bar's wrapper, the same mechanism as the dialog header.
    // top-14 must keep matching the h-14 header height directly above it.
    const pinnedBar = search.parentElement;
    expect(pinnedBar?.classList.contains('sticky')).toBe(true);
    expect(pinnedBar?.classList.contains('top-14')).toBe(true);
    expect(pinnedBar?.classList.contains('z-10')).toBe(true);
    // Rows scroll under the pinned bar, so it must paint its own background.
    expect(pinnedBar?.classList.contains('bg-surface-background')).toBe(true);
    // The pinned bar and the list live in the dialog's scroll container, whose
    // chrome stays put while the rows move.
    expect(pinnedBar?.parentElement?.classList.contains('overflow-y-auto')).toBe(true);
  });

  it('keeps the search focus and typed text while the model list scrolls', () => {
    const { getByLabelText, getByRole } = openPicker();

    const search = getByLabelText('Search models');
    if (!(search instanceof HTMLInputElement)) {
      throw new Error('Search models must be an input');
    }

    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: 'model 5' } });

    const dialog = getByRole('dialog', { name: 'Select model' });
    fireEvent.scroll(dialog, { target: { scrollTop: 400 } });

    const searchAfterScroll = getByLabelText('Search models');
    if (!(searchAfterScroll instanceof HTMLInputElement)) {
      throw new Error('Search models must be an input');
    }

    expect(document.activeElement).toBe(searchAfterScroll);
    expect(searchAfterScroll.value).toBe('model 5');
  });
});

describe('model picker deferred preferences', () => {
  beforeEach(() => {
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    buildRowsSpy.mockClear();
    mockUseModelPreferences.mockClear();
    mockUseModelPreferences.mockReturnValue({
      favorites: new Set<string>(),
      lastSelected: null,
      refetch: vi.fn(),
      status: 'ready',
      toggleError: false,
      toggleFavorite: vi.fn(),
    });
  });

  const modelOptions = [gatewayModel('org/model-0', 'Model 0')];

  it('stays disabled while closed or disabled on a read-only session', () => {
    const view = renderModelPicker({ disabled: true, model: 'org/model-0', modelOptions });

    expect(mockUseModelPreferences).toHaveBeenLastCalledWith({
      auth,
      enabled: false,
      organizationId: undefined,
    });
    expect(buildRowsSpy).not.toHaveBeenCalled();

    fireEvent.click(view.getByLabelText('Model'));
    expect(mockUseModelPreferences).toHaveBeenLastCalledWith({
      auth,
      enabled: false,
      organizationId: undefined,
    });

    view.rerender(modelPickerElement({ disabled: false, model: 'org/model-0', modelOptions }));
    expect(mockUseModelPreferences).toHaveBeenLastCalledWith({
      auth,
      enabled: false,
      organizationId: undefined,
    });
  });

  it('latches enabled after the first interactive open and skips rows while closed', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions });
    expect(mockUseModelPreferences).toHaveBeenLastCalledWith({
      auth,
      enabled: false,
      organizationId: undefined,
    });

    fireEvent.click(view.getByLabelText('Model'));
    expect(mockUseModelPreferences).toHaveBeenLastCalledWith({
      auth,
      enabled: true,
      organizationId: undefined,
    });
    expect(buildRowsSpy).toHaveBeenCalledOnce();

    fireEvent.click(view.getByLabelText('Close model picker'));
    expect(buildRowsSpy).toHaveBeenCalledOnce();
    expect(mockUseModelPreferences).toHaveBeenLastCalledWith({
      auth,
      enabled: true,
      organizationId: undefined,
    });
  });

  it('keeps enabled across disabled toggles and reopening after first open', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions });
    fireEvent.click(view.getByLabelText('Model'));

    view.rerender(modelPickerElement({ disabled: true, model: 'org/model-0', modelOptions }));
    expect(mockUseModelPreferences).toHaveBeenLastCalledWith({
      auth,
      enabled: true,
      organizationId: undefined,
    });

    view.rerender(modelPickerElement({ disabled: false, model: 'org/model-0', modelOptions }));
    fireEvent.click(view.getByLabelText('Model'));
    expect(mockUseModelPreferences).toHaveBeenLastCalledWith({
      auth,
      enabled: true,
      organizationId: undefined,
    });
  });
});

describe('model picker virtualization', () => {
  const catalogSize = 240;
  const largeCatalog = Array.from({ length: catalogSize }, (_, index) =>
    gatewayModel(`org/model-${index}`, `Model ${index}`)
  );
  const originalScrollTo = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo');
  let scrollToSpy: ReturnType<typeof vi.fn>;

  const restoreProperty = (
    target: object,
    key: string,
    descriptor: PropertyDescriptor | undefined
  ): void => {
    if (descriptor) {
      Object.defineProperty(target, key, descriptor);
    } else {
      Reflect.deleteProperty(target, key);
    }
  };

  beforeEach(() => {
    buildRowsSpy.mockClear();
    mockUseModelPreferences.mockReturnValue({
      favorites: new Set<string>(),
      lastSelected: null,
      refetch: vi.fn(),
      status: 'ready',
      toggleError: false,
      toggleFavorite: vi.fn(),
    });
    scrollToSpy = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollTo', {
      configurable: true,
      value: scrollToSpy,
      writable: true,
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function readRect(
      this: Element
    ): DOMRect {
      const height = this.getAttribute('role') === 'dialog' ? 600 : 0;
      const width = this.getAttribute('role') === 'dialog' ? 400 : 0;
      return {
        bottom: height,
        height,
        left: 0,
        right: width,
        toJSON: () => ({}),
        top: 0,
        width,
        x: 0,
        y: 0,
      };
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
      function readOffsetHeight(this: HTMLElement) {
        return this.getAttribute('role') === 'dialog' ? 600 : 0;
      }
    );
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(
      function readOffsetWidth(this: HTMLElement) {
        return this.getAttribute('role') === 'dialog' ? 400 : 0;
      }
    );
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function readScrollHeight(
      this: Element
    ) {
      return this.getAttribute('role') === 'dialog' ? 20_000 : 0;
    });
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function readClientHeight(
      this: Element
    ) {
      return this.getAttribute('role') === 'dialog' ? 600 : 0;
    });
  });

  afterEach(() => {
    restoreProperty(Element.prototype, 'scrollTo', originalScrollTo);
    vi.restoreAllMocks();
  });

  it('mounts only a bounded window of rows for a large catalog', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    expect(buildRowsSpy).not.toHaveBeenCalled();

    fireEvent.click(view.getByLabelText('Model'));
    expect(buildRowsSpy).toHaveBeenCalledOnce();

    const mountedRows = document.querySelectorAll('[data-model-row]');
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(60);
  });

  it('exposes the virtualized list as a labeled group', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    expect(view.getByRole('group', { name: 'Models' })).toBeTruthy();
    expect(view.queryByRole('listbox')).toBeNull();
  });

  it('keeps the virtualized list container out of the tab order', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const container = view.getByRole('group', { name: 'Models' }).parentElement;
    if (container === null) {
      throw new Error('Expected the list container around the model group');
    }

    expect(container.hasAttribute('tabindex')).toBe(false);

    container.focus();
    expect(document.activeElement).not.toBe(container);
  });

  it('scrolls a selected model near the end into view and focuses search without scrolling', () => {
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus');
    const view = renderModelPicker({ model: 'org/model-239', modelOptions: largeCatalog });

    fireEvent.click(view.getByLabelText('Model'));

    const search = view.getByLabelText('Search models');
    expect(document.activeElement).toBe(search);
    expect(focusSpy.mock.calls.some(([options]) => options?.preventScroll === true)).toBe(true);

    const scrollTops = scrollToSpy.mock.calls.map(call => {
      const arg: unknown = call[0];
      return typeof arg === 'object' && arg !== null ? (arg as { top?: number }).top : undefined;
    });
    expect(scrollTops.some(top => typeof top === 'number' && top > 0)).toBe(true);
  });

  it('does not scan rows for the selected model while a search is active', () => {
    const view = renderModelPicker({ model: 'org/model-239', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const search = view.getByLabelText('Search models');
    rowReadCounts.model = 0;
    fireEvent.change(search, { target: { value: 'model' } });

    expect(document.querySelectorAll('[data-model-row]').length).toBeGreaterThan(0);
    expect(rowReadCounts.model).toBeLessThan(catalogSize);
  });

  it('keeps row keys stable across unchanged rerenders and a scroll without scanning the catalog', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const mountedBefore = document.querySelectorAll('[data-index]').length;
    const firstIndexBefore = document.querySelector<HTMLElement>('[data-index]')?.dataset['index'];
    expect(mountedBefore).toBeGreaterThan(0);

    rowReadCounts.key = 0;
    view.rerender(modelPickerElement({ model: 'org/model-0', modelOptions: largeCatalog }));
    view.rerender(modelPickerElement({ model: 'org/model-0', modelOptions: largeCatalog }));

    expect(document.querySelectorAll('[data-index]')).toHaveLength(mountedBefore);
    expect(document.querySelector<HTMLElement>('[data-index]')?.dataset['index']).toBe(
      firstIndexBefore
    );
    expect(rowReadCounts.key).toBeLessThan(catalogSize / 2);

    const dialog = view.getByRole('dialog', { name: 'Select model' });
    rowReadCounts.key = 0;
    dialog.scrollTop = 1200;
    fireEvent.scroll(dialog);

    const firstIndexAfter = document.querySelector<HTMLElement>('[data-index]')?.dataset['index'];
    expect(Number(firstIndexAfter)).toBeGreaterThan(Number(firstIndexBefore));
    expect(document.querySelectorAll('[data-index]').length).toBeLessThan(60);
    expect(rowReadCounts.key).toBeLessThan(catalogSize / 2);
  });

  it('reorders favorites in place while keeping bounded mounts, labels, stars and selection', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    mockUseModelPreferences.mockReturnValue({
      favorites: new Set(['org/model-200']),
      lastSelected: null,
      refetch: vi.fn(),
      status: 'ready',
      toggleError: false,
      toggleFavorite: vi.fn(),
    });
    view.rerender(modelPickerElement({ model: 'org/model-0', modelOptions: largeCatalog }));

    const favoriteRow = document.querySelector<HTMLElement>(
      'button[data-model-id="org/model-200"]'
    );
    const favoriteStar = document.querySelector<HTMLElement>(
      'button[data-model-star="org/model-200"]'
    );
    const selectedRow = document.querySelector<HTMLElement>(
      '[data-index] button[data-model-id="org/model-0"]'
    );
    expect(favoriteRow?.textContent).toContain('Model 200');
    expect(favoriteStar?.getAttribute('aria-pressed')).toBe('true');
    expect(selectedRow?.getAttribute('aria-current')).toBe('true');
    expect(document.querySelectorAll('[data-model-row]').length).toBeLessThan(60);

    const nodesBefore = document.querySelectorAll('[data-index]').length;
    mockUseModelPreferences.mockReturnValue({
      favorites: new Set(['org/model-100']),
      lastSelected: null,
      refetch: vi.fn(),
      status: 'ready',
      toggleError: false,
      toggleFavorite: vi.fn(),
    });
    view.rerender(modelPickerElement({ model: 'org/model-0', modelOptions: largeCatalog }));

    const movedRow = document.querySelector<HTMLElement>('button[data-model-id="org/model-100"]');
    const movedStar = document.querySelector<HTMLElement>(
      'button[data-model-star="org/model-100"]'
    );
    const unfavoritedStar = document.querySelector<HTMLElement>(
      'button[data-model-star="org/model-0"]'
    );
    expect(movedRow?.textContent).toContain('Model 100');
    expect(movedStar?.getAttribute('aria-pressed')).toBe('true');
    expect(unfavoritedStar?.getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelector<HTMLElement>('[data-model-row]')?.dataset['modelRow']).toBe(
      'org/model-100'
    );
    expect(document.querySelector('[data-model-row="org/model-200"]')).toBeNull();
    expect(
      document
        .querySelector<HTMLElement>('[data-index] button[data-model-id="org/model-0"]')
        ?.getAttribute('aria-current')
    ).toBe('true');
    expect(document.querySelectorAll('[data-index]')).toHaveLength(nodesBefore);
    expect(document.querySelectorAll('[data-model-row]').length).toBeLessThan(60);
  });

  it('replaces an equal-sized catalog with updated labels, stars and selection', () => {
    const replacementCatalog = largeCatalog.map((_, index) =>
      index === 0
        ? gatewayModel('org/model-0', 'Fresh Model 0')
        : gatewayModel(`next/model-${index}`, `Next Model ${index}`)
    );
    expect(replacementCatalog).toHaveLength(largeCatalog.length);

    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));
    const nodesBefore = document.querySelectorAll('[data-index]').length;

    mockUseModelPreferences.mockReturnValue({
      favorites: new Set(['next/model-3']),
      lastSelected: null,
      refetch: vi.fn(),
      status: 'ready',
      toggleError: false,
      toggleFavorite: vi.fn(),
    });
    view.rerender(modelPickerElement({ model: 'org/model-0', modelOptions: replacementCatalog }));

    const selectedRow = document.querySelector<HTMLElement>(
      '[data-index] button[data-model-id="org/model-0"]'
    );
    const freshRow = document.querySelector<HTMLElement>(
      '[data-index] button[data-model-id="next/model-3"]'
    );
    const freshStar = document.querySelector<HTMLElement>('button[data-model-star="next/model-3"]');
    expect(selectedRow?.textContent).toContain('Fresh Model 0');
    expect(selectedRow?.getAttribute('aria-current')).toBe('true');
    expect(freshRow?.textContent).toContain('Next Model 3');
    expect(freshStar?.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-model-id="org/model-1"]')).toBeNull();
    expect(document.querySelector('[data-model-row="org/model-1"]')).toBeNull();
    expect(document.querySelectorAll('[data-index]')).toHaveLength(nodesBefore);
    expect(document.querySelectorAll('[data-model-row]').length).toBeLessThan(60);
    expect(document.querySelectorAll('[data-model-row]').length).toBeGreaterThan(0);
  });

  it('resets scroll position to the top when the search changes', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const dialog = view.getByRole('dialog', { name: 'Select model' });
    Object.defineProperty(dialog, 'scrollTop', { configurable: true, value: 400, writable: true });
    scrollToSpy.mockClear();
    const search = view.getByLabelText('Search models');
    fireEvent.change(search, { target: { value: 'model 1' } });

    expect(dialog.scrollTop).toBe(0);
    expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    expect(document.activeElement).toBe(search);
  });

  it('keeps the no-match empty state and clear-search behavior', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const search = view.getByLabelText('Search models');
    fireEvent.change(search, { target: { value: 'no-such-model' } });

    expect(view.getByText(/No models match/)).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Clear search' }));

    expect(document.querySelectorAll('[data-model-row]').length).toBeGreaterThan(0);
  });

  it('keeps keyboard focus inside the dialog when the focused row unmounts', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const rowButton = document.querySelector<HTMLElement>('[data-index] button[data-model-id]');
    if (rowButton === null) {
      throw new Error('Expected a mounted model row');
    }

    rowButton.focus();
    expect(document.activeElement).toBe(rowButton);

    const search = view.getByLabelText('Search models');
    fireEvent.change(search, { target: { value: 'model 239' } });

    const dialog = view.getByRole('dialog', { name: 'Select model' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(
      dialog.querySelector('button[data-model-id="org/model-239"]')
    );
  });

  it('tabs past the last mounted row by scrolling the virtualizer', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const rowButtons = [
      ...document.querySelectorAll<HTMLElement>('[data-index] button[data-model-id]'),
    ];
    const lastMountedRowButton = rowButtons.at(-1);
    if (lastMountedRowButton === undefined) {
      throw new Error('Expected mounted model rows');
    }

    lastMountedRowButton.focus();
    fireEvent.keyDown(lastMountedRowButton, { key: 'Tab' });

    const rowElement = lastMountedRowButton.closest<HTMLElement>('[data-index]');
    const starButton = rowElement?.querySelector<HTMLElement>('button[data-model-star]');
    if (starButton === null || starButton === undefined) {
      throw new Error('Expected a star button on the last mounted row');
    }

    expect(document.activeElement).toBe(starButton);

    scrollToSpy.mockClear();
    fireEvent.keyDown(starButton, { key: 'Tab' });

    const scrollTops = scrollToSpy.mock.calls.map(call => {
      const arg: unknown = call[0];
      return typeof arg === 'object' && arg !== null ? (arg as { top?: number }).top : undefined;
    });
    expect(scrollTops.some(top => typeof top === 'number')).toBe(true);
    expect(document.activeElement).not.toBe(view.getByLabelText('Close model picker'));
  });

  it('drops a pending focus target once its row leaves the filtered rows', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const rowButtons = [
      ...document.querySelectorAll<HTMLElement>('[data-index] button[data-model-id]'),
    ];
    const lastRowButton = rowButtons.at(-1);
    if (lastRowButton === undefined) {
      throw new Error('Expected mounted model rows');
    }

    const lastRowElement = lastRowButton.closest<HTMLElement>('[data-index]');
    lastRowButton.focus();
    fireEvent.keyDown(lastRowButton, { key: 'Tab' });

    const starButton = lastRowElement?.querySelector<HTMLElement>('button[data-model-star]');
    if (starButton === null || starButton === undefined) {
      throw new Error('Expected a star button on the last mounted row');
    }

    expect(document.activeElement).toBe(starButton);
    fireEvent.keyDown(starButton, { key: 'Tab' });

    const search = view.getByLabelText('Search models');
    if (!(search instanceof HTMLInputElement)) {
      throw new Error('Search models must be an input');
    }

    fireEvent.change(search, { target: { value: 'model 0' } });
    search.focus();
    fireEvent.change(search, { target: { value: '' } });

    const focusedRow = document.activeElement?.closest<HTMLElement>('[data-index]');
    expect(focusedRow === null || focusedRow === undefined).toBe(true);
    expect(document.activeElement).toBe(search);
  });

  it('does not steal focus when a pending focus target resolves after blurring to another control', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const rowButtons = [
      ...document.querySelectorAll<HTMLElement>('[data-index] button[data-model-id]'),
    ];
    const lastRowButton = rowButtons.at(-1);
    if (lastRowButton === undefined) {
      throw new Error('Expected mounted model rows');
    }

    const lastRowElement = lastRowButton.closest<HTMLElement>('[data-index]');
    const lastRowIndex = Number(lastRowElement?.dataset['index']);
    const targetModelId = `org/model-${lastRowIndex}`;
    lastRowButton.focus();
    fireEvent.keyDown(lastRowButton, { key: 'Tab' });

    const starButton = lastRowElement?.querySelector<HTMLElement>('button[data-model-star]');
    if (starButton === null || starButton === undefined) {
      throw new Error('Expected a star button on the last mounted row');
    }

    expect(document.activeElement).toBe(starButton);
    fireEvent.keyDown(starButton, { key: 'Tab' });

    starButton.blur();
    expect(document.activeElement).toBe(document.body);

    const search = view.getByLabelText('Search models');
    if (!(search instanceof HTMLInputElement)) {
      throw new Error('Search models must be an input');
    }

    search.focus();
    expect(document.activeElement).toBe(search);

    mockUseModelPreferences.mockReturnValue({
      favorites: new Set([targetModelId]),
      lastSelected: null,
      refetch: vi.fn(),
      status: 'ready',
      toggleError: false,
      toggleFavorite: vi.fn(),
    });
    view.rerender(
      modelPickerElement({
        model: 'org/model-0',
        modelOptions: largeCatalog,
      })
    );

    expect(
      document.querySelector<HTMLElement>(`button[data-model-id="${targetModelId}"]`)
    ).not.toBeNull();
    expect(document.activeElement).toBe(search);
  });

  it('keeps focus in search when a pending focus target still matches the search', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const rowButtons = [
      ...document.querySelectorAll<HTMLElement>('[data-index] button[data-model-id]'),
    ];
    const lastRowButton = rowButtons.at(-1);
    if (lastRowButton === undefined) {
      throw new Error('Expected mounted model rows');
    }

    const lastRowElement = lastRowButton.closest<HTMLElement>('[data-index]');
    const lastRowIndex = Number(lastRowElement?.dataset['index']);
    const pendingModelId = `org/model-${lastRowIndex}`;
    lastRowButton.focus();
    fireEvent.keyDown(lastRowButton, { key: 'Tab' });

    const starButton = lastRowElement?.querySelector<HTMLElement>('button[data-model-star]');
    if (starButton === null || starButton === undefined) {
      throw new Error('Expected a star button on the last mounted row');
    }

    expect(document.activeElement).toBe(starButton);
    fireEvent.keyDown(starButton, { key: 'Tab' });

    const search = view.getByLabelText('Search models');
    if (!(search instanceof HTMLInputElement)) {
      throw new Error('Search models must be an input');
    }

    search.focus();
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: pendingModelId } });

    expect(
      document.querySelector<HTMLElement>(`button[data-model-id="${pendingModelId}"]`)
    ).not.toBeNull();
    expect(document.activeElement).toBe(search);
  });

  it('restores focus to a visible row rather than an offscreen overscan row', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const dialog = view.getByRole('dialog', { name: 'Select model' });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function readRect(
      this: Element
    ): DOMRect {
      if (this.getAttribute('role') === 'dialog') {
        return {
          bottom: 600,
          height: 600,
          left: 0,
          right: 400,
          toJSON: () => ({}),
          top: 0,
          width: 400,
          x: 0,
          y: 0,
        };
      }

      const index = this instanceof HTMLElement ? Number(this.dataset['index']) : Number.NaN;
      if (!Number.isNaN(index)) {
        return {
          bottom: index * 48 + 48,
          height: 48,
          left: 0,
          right: 400,
          toJSON: () => ({}),
          top: index * 48,
          width: 400,
          x: 0,
          y: index * 48,
        };
      }

      return {
        bottom: 0,
        height: 0,
        left: 0,
        right: 0,
        toJSON: () => ({}),
        top: 0,
        width: 0,
        x: 0,
        y: 0,
      };
    });

    const mountedButtons = [
      ...dialog.querySelectorAll<HTMLElement>('[data-index] button[data-model-id]'),
    ];
    const overscanButton = mountedButtons.findLast(button => {
      const row = button.closest<HTMLElement>('[data-index]');
      return row !== null && Number(row.dataset['index']) > 12;
    });
    if (overscanButton === undefined) {
      throw new Error('Expected a mounted overscan row');
    }

    overscanButton.focus();
    expect(document.activeElement).toBe(overscanButton);

    const search = view.getByLabelText('Search models');
    fireEvent.change(search, { target: { value: 'model 2' } });

    const activeRow = document.activeElement?.closest<HTMLElement>('[data-index]');
    if (activeRow === null || activeRow === undefined) {
      throw new Error('Expected focus to be restored inside a row');
    }

    const rect = activeRow.getBoundingClientRect();
    expect(rect.bottom).toBeGreaterThan(0);
    expect(rect.top).toBeLessThan(600);
  });

  it('restores focus to a row visible below the sticky chrome', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const dialog = view.getByRole('dialog', { name: 'Select model' });
    const search = view.getByLabelText('Search models');
    const chromeElement = search.parentElement;
    if (chromeElement === null) {
      throw new Error('Expected the sticky search chrome around the search input');
    }

    const chromeBottom = 144;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function readRect(
      this: Element
    ): DOMRect {
      if (this === chromeElement) {
        return {
          bottom: chromeBottom,
          height: chromeBottom,
          left: 0,
          right: 400,
          toJSON: () => ({}),
          top: 0,
          width: 400,
          x: 0,
          y: 0,
        };
      }

      if (this.getAttribute('role') === 'dialog') {
        return {
          bottom: 600,
          height: 600,
          left: 0,
          right: 400,
          toJSON: () => ({}),
          top: 0,
          width: 400,
          x: 0,
          y: 0,
        };
      }

      const index = this instanceof HTMLElement ? Number(this.dataset['index']) : Number.NaN;
      if (!Number.isNaN(index)) {
        return {
          bottom: index * 48 + 48,
          height: 48,
          left: 0,
          right: 400,
          toJSON: () => ({}),
          top: index * 48,
          width: 400,
          x: 0,
          y: index * 48,
        };
      }

      return {
        bottom: 0,
        height: 0,
        left: 0,
        right: 0,
        toJSON: () => ({}),
        top: 0,
        width: 0,
        x: 0,
        y: 0,
      };
    });

    const firstModelButton = dialog.querySelector<HTMLElement>(
      '[data-index] button[data-model-id]'
    );
    if (firstModelButton === null) {
      throw new Error('Expected a mounted model row');
    }

    firstModelButton.focus();
    expect(document.activeElement).toBe(firstModelButton);

    fireEvent.change(search, { target: { value: 'model 2' } });

    const activeRow = document.activeElement?.closest<HTMLElement>('[data-index]');
    if (activeRow === null || activeRow === undefined) {
      throw new Error('Expected focus to be restored inside a row');
    }

    const rect = activeRow.getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(chromeBottom);
    expect(rect.bottom).toBeLessThanOrEqual(600);
  });

  it('follows a pending focus target after favorites reorder the rows', () => {
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const rowButtons = [
      ...document.querySelectorAll<HTMLElement>('[data-index] button[data-model-id]'),
    ];
    const lastRowButton = rowButtons.at(-1);
    if (lastRowButton === undefined) {
      throw new Error('Expected mounted model rows');
    }

    const lastRowElement = lastRowButton.closest<HTMLElement>('[data-index]');
    const lastRowIndex = Number(lastRowElement?.dataset['index']);
    const targetModelId = `org/model-${lastRowIndex}`;
    lastRowButton.focus();
    fireEvent.keyDown(lastRowButton, { key: 'Tab' });

    const starButton = lastRowElement?.querySelector<HTMLElement>('button[data-model-star]');
    if (starButton === null || starButton === undefined) {
      throw new Error('Expected a star button on the last mounted row');
    }

    fireEvent.keyDown(starButton, { key: 'Tab' });

    mockUseModelPreferences.mockReturnValue({
      favorites: new Set([targetModelId]),
      lastSelected: null,
      refetch: vi.fn(),
      status: 'ready',
      toggleError: false,
      toggleFavorite: vi.fn(),
    });
    view.rerender(
      modelPickerElement({
        model: 'org/model-0',
        modelOptions: largeCatalog,
      })
    );

    expect(document.activeElement).toBe(
      document.querySelector(`button[data-model-id="${targetModelId}"]`)
    );
  });

  it('skips disabled star buttons when tabbing between rows', () => {
    mockUseModelPreferences.mockReturnValue({
      favorites: new Set<string>(),
      lastSelected: null,
      refetch: vi.fn(),
      status: 'loading',
      toggleError: false,
      toggleFavorite: vi.fn(),
    });
    const view = renderModelPicker({ model: 'org/model-0', modelOptions: largeCatalog });
    fireEvent.click(view.getByLabelText('Model'));

    const rowButtons = [
      ...document.querySelectorAll<HTMLElement>('[data-index] button[data-model-id]'),
    ];
    const [firstRowButton, secondRowButton] = rowButtons;
    if (firstRowButton === undefined || secondRowButton === undefined) {
      throw new Error('Expected mounted model rows');
    }

    firstRowButton.focus();
    fireEvent.keyDown(firstRowButton, { key: 'Tab' });

    expect(document.activeElement).toBe(secondRowButton);
  });
});
