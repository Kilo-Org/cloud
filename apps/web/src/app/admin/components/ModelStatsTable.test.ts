import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { Root } from 'react-dom/client';
import type { ModelStatsTable as ModelStatsTableComponent } from './ModelStatsTable';

const mockPush = jest.fn<void, [string]>();
const mockUpdateModelMutateAsync = jest.fn();
let mockSearchParams = new URLSearchParams();
const mockUseModelStatsList = jest.fn();
let mockLocation: URL;
let mockHistory: {
  state: unknown;
  replaceState: jest.Mock<void, [unknown, string, string]>;
};
let mockReplaceState: jest.Mock<void, [unknown, string, string]>;

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@/app/admin/api/model-stats/hooks', () => ({
  useModelStatsList: (params: unknown) => mockUseModelStatsList(params),
  useUpdateModel: () => ({ mutateAsync: mockUpdateModelMutateAsync }),
  useCreateModel: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useTriggerStatsUpdate: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useBustModelStatsCache: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@/app/admin/components/AdminPage', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement('div', null, children),
  };
});

jest.mock('@/components/ui/breadcrumb', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement('span', null, children);
  return { BreadcrumbItem: PassThrough, BreadcrumbPage: PassThrough };
});

jest.mock('@/components/ui/dialog', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement(ReactActual.Fragment, null, children);
  return {
    Dialog: () => null,
    DialogContent: PassThrough,
    DialogHeader: PassThrough,
    DialogTitle: PassThrough,
    DialogTrigger: PassThrough,
  };
});

jest.mock('@/components/ui/switch', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Switch: ({
      checked,
      disabled,
      onCheckedChange,
    }: {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (checked: boolean) => void;
    }) =>
      ReactActual.createElement('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': String(Boolean(checked)),
        disabled,
        onClick: () => onCheckedChange?.(!checked),
      }),
  };
});

// Linkedom dispatches input events but does not emulate the browser change-event plugin.
jest.mock('@/components/ui/input', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
      ReactActual.createElement('input', { ...props, onInput: onChange }),
  };
});

const SEARCH_PLACEHOLDER = 'Search by name, OpenRouter ID, or slug...';
const DEBOUNCE_MS = 500;

const emptyModelsResponse = {
  data: {
    models: [],
    pagination: { page: 1, totalPages: 1, total: 0 },
    lastUpdated: null,
  },
  isLoading: false,
};

type TestModel = {
  id: string;
  name: string;
  openrouterId: string;
  slug: string | null;
  aaSlug: string | null;
  codingIndex: string | null;
  isActive: boolean | null;
  isFeatured: boolean | null;
  isStealth: boolean | null;
  createdAt: string;
  updatedAt: string | null;
};

function makeModel(overrides: Partial<TestModel> = {}): TestModel {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Test Model',
    openrouterId: 'test/model',
    slug: 'test-model',
    aaSlug: 'old-slug',
    codingIndex: '50',
    isActive: true,
    isFeatured: false,
    isStealth: false,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: null,
    ...overrides,
  };
}

function modelsResponse(models: TestModel[]) {
  return {
    data: {
      models,
      pagination: { page: 1, totalPages: 1, total: models.length },
      lastUpdated: null,
    },
    isLoading: false,
  };
}

let container: HTMLElement;
let root: Root;
let mounted = true;
let cleanup: () => void;
let ModelStatsTable: typeof ModelStatsTableComponent;

beforeEach(async () => {
  jest.clearAllMocks();
  mockUpdateModelMutateAsync.mockReset();
  mockUpdateModelMutateAsync.mockResolvedValue(undefined);
  jest.useFakeTimers();
  mockSearchParams = new URLSearchParams();
  mounted = true;
  mockUseModelStatsList.mockReturnValue(emptyModelsResponse);

  const { parseHTML } = createRequire(__filename)('linkedom') as {
    parseHTML: (
      html: string,
      globals: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout; location: URL }
    ) => { window: typeof globalThis; document: Document };
  };
  const location = new URL('https://example.test/admin/model-stats');
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>', {
    setTimeout,
    clearTimeout,
    location,
  });
  const history = {
    state: null as unknown,
    replaceState: jest.fn((state: unknown, _title: string, url: string) => {
      history.state = state;
      const parsed = new URL(url, location.href);
      location.pathname = parsed.pathname;
      location.search = parsed.search;
      location.hash = parsed.hash;
    }),
  };
  Object.defineProperty(window, 'history', {
    configurable: true,
    writable: true,
    value: history,
  });
  const pageWindow = new Proxy(window, {
    get(target, property, receiver) {
      if (property === 'location') return location;
      return Reflect.get(target, property, receiver);
    },
  }) as typeof window;
  mockLocation = location;
  mockHistory = history;
  mockReplaceState = history.replaceState;
  document.oninput = null;
  const globals = {
    React,
    window: pageWindow,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    HTMLInputElement: window.HTMLInputElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  Object.assign(globalThis, globals);
  cleanup = () => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };

  const element = document.getElementById('root');
  if (!element) throw new Error('Test root missing');
  container = element;
  const { createRoot } = await import('react-dom/client');
  ({ ModelStatsTable } = await import('./ModelStatsTable'));
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(ModelStatsTable));
  });
});

afterEach(async () => {
  if (mounted) {
    await act(async () => {
      root?.unmount();
    });
  }
  jest.useRealTimers();
  cleanup?.();
});

function searchInput(): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(
    `input[placeholder="${SEARCH_PLACEHOLDER}"]`
  );
  if (!input) throw new Error('Search input missing');
  return input;
}

function setInputValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function pressEscape(input: HTMLInputElement) {
  const event = new Event('keydown', { bubbles: true });
  Object.defineProperty(event, 'key', { value: 'Escape' });
  input.dispatchEvent(event);
}

function clearButton(): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]');
  if (!button) throw new Error('Clear search button missing');
  return button;
}

async function advanceTimers(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
}

async function rerenderWithSearchParams(params: URLSearchParams) {
  mockSearchParams = params;
  mockLocation.search = params.toString() ? `?${params.toString()}` : '';
  await act(async () => {
    root.render(createElement(ModelStatsTable));
  });
}

function parsedReplaceUrl(index = 0): URL {
  const call = mockHistory.replaceState.mock.calls[index];
  if (!call) throw new Error(`Missing history.replaceState call at index ${index}`);
  return new URL(call[2], 'https://example.com');
}

async function renderModels(models: TestModel[]) {
  mockUseModelStatsList.mockReturnValue(modelsResponse(models));
  await rerenderWithSearchParams(new URLSearchParams());
}

function badge(): HTMLElement {
  const element = container.querySelector<HTMLElement>('span[data-slot="badge"]');
  if (!element) throw new Error('Active badge missing');
  return element;
}

function switches(): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'));
}

function labels(): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-slot="label"]'));
}

function labelWithText(text: string): HTMLElement {
  const label = labels().find(element => element.textContent?.trim() === text);
  if (!label) throw new Error(`Label "${text}" missing`);
  return label;
}

function aaSlugInput(): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[class*="w-32"]');
  if (!input) throw new Error('AA Slug input missing');
  return input;
}

function aaSlugButtons(): HTMLButtonElement[] {
  const input = aaSlugInput();
  const parent = input.parentElement;
  if (!parent) throw new Error('AA Slug editor missing');
  return Array.from(parent.querySelectorAll<HTMLButtonElement>('button'));
}

it('toggles isActive, isFeatured, and isStealth with explicit field intent', async () => {
  const model = makeModel();
  mockUpdateModelMutateAsync.mockResolvedValue(undefined);
  await renderModels([model]);

  await act(async () => {
    badge().click();
  });
  expect(mockUpdateModelMutateAsync).toHaveBeenLastCalledWith({
    id: model.id,
    isActive: false,
  });

  await act(async () => {
    switches()[0].click();
  });
  expect(mockUpdateModelMutateAsync).toHaveBeenLastCalledWith({
    id: model.id,
    isFeatured: true,
  });

  await act(async () => {
    labelWithText('Stealth').click();
  });
  expect(mockUpdateModelMutateAsync).toHaveBeenLastCalledWith({
    id: model.id,
    isStealth: true,
  });
});

it('toggles boolean fields without overwriting an open AA Slug edit', async () => {
  const model = makeModel();
  mockUpdateModelMutateAsync.mockResolvedValue(undefined);
  await renderModels([model]);

  await act(async () => {
    const aaSlugButton = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent?.trim() === 'old-slug'
    );
    if (!aaSlugButton) throw new Error('AA Slug cell button missing');
    aaSlugButton.click();
  });

  await act(async () => {
    setInputValue(aaSlugInput(), 'new-slug');
  });

  await act(async () => {
    badge().click();
  });

  expect(mockUpdateModelMutateAsync).toHaveBeenCalledTimes(1);
  expect(mockUpdateModelMutateAsync).toHaveBeenCalledWith({
    id: model.id,
    isActive: false,
  });
  expect(aaSlugInput().value).toBe('new-slug');

  await act(async () => {
    aaSlugButtons()[0].click();
  });
  expect(mockUpdateModelMutateAsync).toHaveBeenLastCalledWith({
    id: model.id,
    aaSlug: 'new-slug',
  });
  expect(container.querySelector<HTMLInputElement>('input[class*="w-32"]')).toBeNull();
});

it('exposes accessible names for the inline AA Slug input and controls', async () => {
  const model = makeModel();
  mockUpdateModelMutateAsync.mockResolvedValue(undefined);
  await renderModels([model]);

  await act(async () => {
    const aaSlugButton = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent?.trim() === 'old-slug'
    );
    if (!aaSlugButton) throw new Error('AA Slug cell button missing');
    aaSlugButton.click();
  });

  expect(aaSlugInput().getAttribute('aria-label')).toBe('AA slug');
  expect(aaSlugButtons().map(button => button.getAttribute('aria-label'))).toEqual([
    'Save AA slug',
    'Cancel AA slug edit',
  ]);
});

it('shows Updating... only for the in-flight field and clears state when it rejects', async () => {
  const model = makeModel();
  let rejectUpdate: (error: Error) => void = () => {};
  mockUpdateModelMutateAsync.mockReturnValue(
    new Promise<void>((_, reject) => {
      rejectUpdate = reject;
    })
  );
  await renderModels([model]);

  await act(async () => {
    switches()[0].click();
  });

  expect(container.querySelector('.opacity-50')).not.toBeNull();
  expect(labelWithText('Updating...').textContent).toBe('Updating...');
  expect(badge().textContent?.trim()).toBe('Active');
  expect(labels().map(label => label.textContent?.trim())).toContain('Stealth');

  await act(async () => {
    rejectUpdate(new Error('Update failed'));
  });

  expect(container.querySelector('.opacity-50')).toBeNull();
  expect(labels().map(label => label.textContent?.trim())).not.toContain('Updating...');
  expect(badge().textContent?.trim()).toBe('Active');
});

it('locks all row controls while any model update is in flight', async () => {
  const firstModel = makeModel();
  const secondModel = makeModel({
    id: '00000000-0000-4000-8000-000000000002',
    name: 'Second Model',
    openrouterId: 'test/second',
    aaSlug: 'other-slug',
  });
  let resolveUpdate: () => void = () => {};
  mockUpdateModelMutateAsync.mockReturnValue(
    new Promise<void>(resolve => {
      resolveUpdate = resolve;
    })
  );
  await renderModels([firstModel, secondModel]);

  await act(async () => {
    switches()[0].click();
  });

  expect(switches().every(button => button.disabled)).toBe(true);
  const secondBadge = container.querySelectorAll<HTMLElement>('span[data-slot="badge"]')[1];
  await act(async () => {
    secondBadge.click();
  });
  expect(mockUpdateModelMutateAsync).toHaveBeenCalledTimes(1);
  expect(mockUpdateModelMutateAsync).toHaveBeenCalledWith({
    id: firstModel.id,
    isFeatured: true,
  });

  await act(async () => {
    resolveUpdate();
  });
  expect(switches().every(button => !button.disabled)).toBe(true);
});

it('debounces rapid typing into one URL sync and one settled list query', async () => {
  await rerenderWithSearchParams(new URLSearchParams('limit=50&page=3&isActive=true'));
  const input = searchInput();
  const listCallsBeforeTyping = mockUseModelStatsList.mock.calls.length;

  await act(async () => {
    setInputValue(input, 'g');
    setInputValue(input, 'gp');
    setInputValue(input, 'gpt');
  });
  expect(input.value).toBe('gpt');
  expect(mockReplaceState).not.toHaveBeenCalled();
  expect(mockPush).not.toHaveBeenCalled();
  expect(mockUseModelStatsList).toHaveBeenCalledTimes(listCallsBeforeTyping);
  expect(mockUseModelStatsList.mock.calls.some(([params]) => params.search === 'gpt')).toBe(false);

  await advanceTimers(DEBOUNCE_MS - 1);
  expect(mockReplaceState).not.toHaveBeenCalled();

  await advanceTimers(1);
  expect(mockReplaceState).toHaveBeenCalledTimes(1);
  expect(mockPush).not.toHaveBeenCalled();
  const replaced = parsedReplaceUrl();
  expect(replaced.pathname).toBe('/admin/model-stats');
  expect(replaced.searchParams.get('search')).toBe('gpt');
  expect(replaced.searchParams.get('page')).toBe('1');
  expect(replaced.searchParams.get('limit')).toBe('50');
  expect(replaced.searchParams.get('isActive')).toBe('true');

  const settledCalls = mockUseModelStatsList.mock.calls.filter(
    ([params]) => params.search === 'gpt'
  );
  expect(settledCalls).toHaveLength(1);
  expect(settledCalls[0][0]).toMatchObject({
    search: 'gpt',
    page: 1,
    limit: 50,
    isActive: 'true',
  });

  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockReplaceState).toHaveBeenCalledTimes(1);
});

it('does not update the URL when typing is reverted before the debounce expires', async () => {
  await rerenderWithSearchParams(new URLSearchParams('search=existing'));
  const input = searchInput();
  expect(input.value).toBe('existing');

  await act(async () => {
    setInputValue(input, 'existing-next');
    setInputValue(input, 'existing');
  });
  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockReplaceState).not.toHaveBeenCalled();
  expect(mockPush).not.toHaveBeenCalled();
});

it('synchronizes external URL search changes without scheduling replaceState', async () => {
  await rerenderWithSearchParams(new URLSearchParams('search=alpha'));
  expect(searchInput().value).toBe('alpha');

  await rerenderWithSearchParams(new URLSearchParams('search=beta&page=2'));
  expect(searchInput().value).toBe('beta');
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({
    search: 'beta',
    page: 2,
  });

  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockReplaceState).not.toHaveBeenCalled();
  expect(mockPush).not.toHaveBeenCalled();
});

it('clears a non-empty search via the Clear button and resets to page 1', async () => {
  await rerenderWithSearchParams(
    new URLSearchParams('search=claude&page=3&limit=50&isActive=true')
  );

  await act(async () => {
    clearButton().click();
  });

  expect(mockReplaceState).toHaveBeenCalledTimes(1);
  expect(mockPush).not.toHaveBeenCalled();
  const replaced = parsedReplaceUrl();
  expect(replaced.searchParams.has('search')).toBe(false);
  expect(replaced.searchParams.get('page')).toBe('1');
  expect(replaced.searchParams.get('limit')).toBe('50');
  expect(replaced.searchParams.get('isActive')).toBe('true');
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({
    search: '',
    page: 1,
    limit: 50,
    isActive: 'true',
  });
});

it('clears a non-empty search via Escape and skips navigation when already empty', async () => {
  await rerenderWithSearchParams(new URLSearchParams('search=claude&page=3'));
  expect(searchInput().value).toBe('claude');

  await act(async () => {
    pressEscape(searchInput());
  });
  expect(mockReplaceState).toHaveBeenCalledTimes(1);
  const replaced = parsedReplaceUrl();
  expect(replaced.searchParams.has('search')).toBe(false);
  expect(replaced.searchParams.get('page')).toBe('1');
  expect(searchInput().value).toBe('');
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({
    search: '',
    page: 1,
  });

  await act(async () => {
    pressEscape(searchInput());
  });
  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockReplaceState).toHaveBeenCalledTimes(1);
  expect(mockPush).not.toHaveBeenCalled();
});

it('preserves keystrokes typed after a debounced sync before URL echo', async () => {
  const input = searchInput();
  await act(async () => {
    setInputValue(input, 'gpt');
  });
  await advanceTimers(DEBOUNCE_MS);
  expect(mockReplaceState).toHaveBeenCalledTimes(1);
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({ search: 'gpt' });

  await act(async () => {
    setInputValue(input, 'gpt-5');
  });
  expect(searchInput().value).toBe('gpt-5');

  await rerenderWithSearchParams(parsedReplaceUrl().searchParams);
  expect(searchInput().value).toBe('gpt-5');

  await advanceTimers(DEBOUNCE_MS);
  expect(mockReplaceState).toHaveBeenCalledTimes(2);
  expect(parsedReplaceUrl(1).searchParams.get('search')).toBe('gpt-5');
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({ search: 'gpt-5' });
});

it('immediately clears a debounced search and updates the URL', async () => {
  const input = searchInput();
  await act(async () => {
    setInputValue(input, 'abc');
  });
  await advanceTimers(DEBOUNCE_MS);
  expect(mockReplaceState).toHaveBeenCalledTimes(1);
  expect(parsedReplaceUrl().searchParams.get('search')).toBe('abc');
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({ search: 'abc' });

  await act(async () => {
    clearButton().click();
  });
  expect(searchInput().value).toBe('');
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({ search: '', page: 1 });
  expect(mockReplaceState).toHaveBeenCalledTimes(2);
  expect(parsedReplaceUrl(1).searchParams.has('search')).toBe(false);

  await advanceTimers(DEBOUNCE_MS);
  expect(mockReplaceState).toHaveBeenCalledTimes(2);
  expect(mockPush).not.toHaveBeenCalled();
});

it('does not reschedule a duplicate clear before navigation settles', async () => {
  await rerenderWithSearchParams(new URLSearchParams('search=claude&page=3'));

  await act(async () => {
    clearButton().click();
  });
  expect(mockReplaceState).toHaveBeenCalledTimes(1);

  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockReplaceState).toHaveBeenCalledTimes(1);

  await act(async () => {
    pressEscape(searchInput());
  });
  await advanceTimers(DEBOUNCE_MS * 2);
  expect(searchInput().value).toBe('');
  expect(mockReplaceState).toHaveBeenCalledTimes(1);
  expect(mockPush).not.toHaveBeenCalled();
});

it('preserves unrelated query params, hash, and history state on URL updates', async () => {
  await rerenderWithSearchParams(new URLSearchParams('isActive=false&unrelated=keep&limit=50'));
  mockLocation.hash = '#section';
  const preservedState = { from: 'initial' };
  mockHistory.state = preservedState;

  await act(async () => {
    setInputValue(searchInput(), 'needle');
  });
  await advanceTimers(DEBOUNCE_MS);

  expect(mockReplaceState).toHaveBeenCalledTimes(1);
  const [state, , rawUrl] = mockHistory.replaceState.mock.calls[0];
  expect(state).toBe(preservedState);
  const replaced = parsedReplaceUrl();
  expect(replaced.pathname).toBe('/admin/model-stats');
  expect(replaced.hash).toBe('#section');
  expect(replaced.searchParams.get('unrelated')).toBe('keep');
  expect(replaced.searchParams.get('isActive')).toBe('false');
  expect(replaced.searchParams.get('search')).toBe('needle');
  expect(replaced.searchParams.get('page')).toBe('1');
  expect(replaced.searchParams.get('limit')).toBe('50');
  expect(rawUrl).not.toContain('?&');
  expect(mockPush).not.toHaveBeenCalled();
});

it('invalidates local table state when external URL search params change', async () => {
  await rerenderWithSearchParams(new URLSearchParams('search=alpha'));
  await act(async () => {
    setInputValue(searchInput(), 'local');
  });
  await advanceTimers(DEBOUNCE_MS);
  expect(mockReplaceState).toHaveBeenCalledTimes(1);
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({ search: 'local' });

  await rerenderWithSearchParams(new URLSearchParams('search=beta&page=2'));
  expect(searchInput().value).toBe('beta');
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({
    search: 'beta',
    page: 2,
  });
  expect(mockReplaceState).toHaveBeenCalledTimes(1);
  expect(mockPush).not.toHaveBeenCalled();
});

it('updates page queries immediately via Previous and Next without router.push', async () => {
  mockUseModelStatsList.mockReturnValue({
    data: {
      models: [makeModel()],
      pagination: { page: 1, totalPages: 3, total: 30 },
      lastUpdated: null,
    },
    isLoading: false,
  });
  await rerenderWithSearchParams(new URLSearchParams('search=claude&page=1&limit=10'));

  const nextButton = Array.from(container.querySelectorAll('button')).find(
    button => button.textContent?.trim() === 'Next'
  );
  if (!nextButton) throw new Error('Next button missing');
  await act(async () => {
    nextButton.click();
  });
  expect(mockReplaceState).toHaveBeenCalledTimes(1);
  expect(parsedReplaceUrl().searchParams.get('page')).toBe('2');
  expect(parsedReplaceUrl().searchParams.get('search')).toBe('claude');
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({
    search: 'claude',
    page: 2,
    limit: 10,
  });

  const previousButton = Array.from(container.querySelectorAll('button')).find(
    button => button.textContent?.trim() === 'Previous'
  );
  if (!previousButton) throw new Error('Previous button missing');
  await act(async () => {
    previousButton.click();
  });
  expect(mockReplaceState).toHaveBeenCalledTimes(2);
  expect(parsedReplaceUrl(1).searchParams.get('page')).toBe('1');
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({
    search: 'claude',
    page: 1,
    limit: 10,
  });
  expect(mockPush).not.toHaveBeenCalled();
});

it('keeps table state updates working when history.replaceState throws', async () => {
  mockHistory.replaceState.mockImplementation(() => {
    throw new Error('restricted environment');
  });
  const input = searchInput();

  await act(async () => {
    setInputValue(input, 'safe');
  });
  await advanceTimers(DEBOUNCE_MS);

  expect(searchInput().value).toBe('safe');
  expect(mockUseModelStatsList.mock.calls.at(-1)?.[0]).toMatchObject({ search: 'safe', page: 1 });
  expect(mockPush).not.toHaveBeenCalled();
});

it.each([
  ['true', 'true'],
  ['false', 'false'],
  [null, ''],
  ['maybe', ''],
  ['TRUE', ''],
])('passes isActive=%s to the list query as %j', async (raw, expected) => {
  const params = new URLSearchParams();
  if (raw !== null) params.set('isActive', raw);
  await rerenderWithSearchParams(params);

  const lastCall = mockUseModelStatsList.mock.calls.at(-1)?.[0] as { isActive?: string };
  expect(lastCall?.isActive).toBe(expected);
});

it('cancels a pending debounce when unmounted', async () => {
  const input = searchInput();
  await act(async () => {
    setInputValue(input, 'pending');
  });
  await advanceTimers(DEBOUNCE_MS - 100);

  await act(async () => {
    root.unmount();
  });
  mounted = false;
  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockReplaceState).not.toHaveBeenCalled();
  expect(mockPush).not.toHaveBeenCalled();
});
