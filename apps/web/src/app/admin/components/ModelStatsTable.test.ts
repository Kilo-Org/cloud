import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { Root } from 'react-dom/client';
import type { ModelStatsTable as ModelStatsTableComponent } from './ModelStatsTable';

const mockPush = jest.fn<void, [string]>();
const mockUpdateMutateAsync = jest.fn();
let mockSearchParams = new URLSearchParams();
const mockUseModelStatsList = jest.fn();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@/app/admin/api/model-stats/hooks', () => ({
  useModelStatsList: (params: unknown) => mockUseModelStatsList(params),
  useUpdateModel: () => ({ mutateAsync: mockUpdateMutateAsync }),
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

let container: HTMLElement;
let root: Root;
let mounted = true;
let cleanup: () => void;
let ModelStatsTable: typeof ModelStatsTableComponent;

beforeEach(async () => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  mockSearchParams = new URLSearchParams();
  mounted = true;
  mockUpdateMutateAsync.mockResolvedValue(undefined);
  mockUseModelStatsList.mockReturnValue(emptyModelsResponse);

  const { parseHTML } = createRequire(__filename)('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  document.oninput = null;
  const globals = {
    React,
    window,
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
  await act(async () => {
    root.render(createElement(ModelStatsTable));
  });
}

function parsedPushUrl(index = 0): URL {
  const call = mockPush.mock.calls[index];
  if (!call) throw new Error(`Missing router.push call at index ${index}`);
  return new URL(call[0], 'https://example.com');
}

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

const baseModel: TestModel = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Test Model',
  openrouterId: 'openrouter/test-model',
  slug: 'test-model',
  aaSlug: 'aa-model',
  codingIndex: '50',
  isActive: false,
  isFeatured: false,
  isStealth: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: null,
};

async function renderWithModels(models: TestModel[]) {
  mockUseModelStatsList.mockReturnValue({
    data: {
      models,
      pagination: { page: 1, totalPages: 1, total: models.length },
      lastUpdated: null,
    },
    isLoading: false,
  });
  await act(async () => {
    root.render(createElement(ModelStatsTable));
  });
}

function activeBadge(): HTMLElement {
  const badge = container.querySelector<HTMLElement>('span[data-slot="badge"]');
  if (!badge) throw new Error('Active badge missing');
  return badge;
}

function labelByText(text: string): HTMLElement {
  const label = Array.from(container.querySelectorAll<HTMLElement>('label')).find(element =>
    element.textContent?.includes(text)
  );
  if (!label) throw new Error(`Label with text "${text}" missing`);
  return label;
}

function aaSlugInput(): HTMLInputElement {
  const input = Array.from(container.querySelectorAll<HTMLInputElement>('input')).find(element =>
    element.className.includes('h-8')
  );
  if (!input) throw new Error('AA Slug input missing');
  return input;
}

function checkButtonFor(input: HTMLInputElement): HTMLButtonElement {
  const button = input.parentElement?.querySelector<HTMLButtonElement>('button');
  if (!button) throw new Error('AA Slug save button missing');
  return button;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

it('sends each first-click boolean toggle immediately', async () => {
  await renderWithModels([baseModel]);

  await act(async () => {
    activeBadge().click();
  });
  expect(mockUpdateMutateAsync).toHaveBeenLastCalledWith({
    id: baseModel.id,
    isActive: true,
  });

  await act(async () => {
    labelByText('Featured').click();
  });
  expect(mockUpdateMutateAsync).toHaveBeenLastCalledWith({
    id: baseModel.id,
    isFeatured: true,
  });

  await act(async () => {
    labelByText('Stealth').click();
  });
  expect(mockUpdateMutateAsync).toHaveBeenLastCalledWith({
    id: baseModel.id,
    isStealth: true,
  });
});

it('toggles a boolean while aaSlug is being edited without overwriting it', async () => {
  await renderWithModels([baseModel]);
  await act(async () => {
    const editButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      button => button.textContent === 'aa-model'
    );
    editButton?.click();
  });

  const input = aaSlugInput();
  await act(async () => {
    input.value = 'in-progress-slug';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  await act(async () => {
    activeBadge().click();
  });

  expect(mockUpdateMutateAsync).toHaveBeenCalledTimes(1);
  expect(mockUpdateMutateAsync).toHaveBeenCalledWith({
    id: baseModel.id,
    isActive: true,
  });
  expect(aaSlugInput().value).toBe('in-progress-slug');
});

it('saves an inline aaSlug edit and keeps the draft open on error', async () => {
  await renderWithModels([baseModel]);
  await act(async () => {
    const editButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      button => button.textContent === 'aa-model'
    );
    editButton?.click();
  });

  const input = aaSlugInput();
  await act(async () => {
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    checkButtonFor(input).click();
  });

  expect(mockUpdateMutateAsync).toHaveBeenCalledWith({ id: baseModel.id, aaSlug: null });
  expect(container.querySelector('input.h-8')).toBeNull();

  mockUpdateMutateAsync.mockRejectedValueOnce(new Error('save failed'));
  await act(async () => {
    const editButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      button => button.textContent === 'aa-model'
    );
    editButton?.click();
  });
  const retryInput = aaSlugInput();
  await act(async () => {
    retryInput.value = 'new-slug';
    retryInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    checkButtonFor(retryInput).click();
  });

  expect(mockUpdateMutateAsync).toHaveBeenLastCalledWith({
    id: baseModel.id,
    aaSlug: 'new-slug',
  });
  expect(aaSlugInput().value).toBe('new-slug');
});

it('tracks one in-flight field, ignores concurrent clicks, and clears on failure', async () => {
  const secondModel = { ...baseModel, id: '00000000-0000-4000-8000-000000000002', name: 'Two' };
  await renderWithModels([baseModel, secondModel]);
  const pending = deferred<void>();
  mockUpdateMutateAsync.mockReturnValueOnce(pending.promise);

  await act(async () => {
    activeBadge().click();
  });
  expect(activeBadge().textContent).toBe('Updating...');
  expect(labelByText('Featured').textContent).toBe('Featured');

  await act(async () => {
    labelByText('Featured').click();
  });
  expect(mockUpdateMutateAsync).toHaveBeenCalledTimes(1);

  await act(async () => {
    pending.reject(new Error('toggle failed'));
    await pending.promise.catch(() => {});
  });
  expect(activeBadge().textContent).toBe('Inactive');

  mockUpdateMutateAsync.mockRejectedValueOnce(new Error('second failure'));
  await act(async () => {
    labelByText('Stealth').click();
  });
  expect(mockUpdateMutateAsync).toHaveBeenLastCalledWith({
    id: baseModel.id,
    isStealth: true,
  });
  expect(labelByText('Stealth').textContent).toBe('Stealth');
});

it('debounces rapid typing into one navigation and one settled list query', async () => {
  await rerenderWithSearchParams(new URLSearchParams('limit=50&page=3&isActive=true'));
  const input = searchInput();
  const listCallsBeforeTyping = mockUseModelStatsList.mock.calls.length;

  await act(async () => {
    setInputValue(input, 'g');
    setInputValue(input, 'gp');
    setInputValue(input, 'gpt');
  });
  expect(input.value).toBe('gpt');
  expect(mockPush).not.toHaveBeenCalled();
  expect(mockUseModelStatsList).toHaveBeenCalledTimes(listCallsBeforeTyping);
  expect(mockUseModelStatsList.mock.calls.some(([params]) => params.search === 'gpt')).toBe(false);

  await advanceTimers(DEBOUNCE_MS - 1);
  expect(mockPush).not.toHaveBeenCalled();

  await advanceTimers(1);
  expect(mockPush).toHaveBeenCalledTimes(1);
  const pushed = parsedPushUrl();
  expect(pushed.pathname).toBe('/admin/model-stats');
  expect(pushed.searchParams.get('search')).toBe('gpt');
  expect(pushed.searchParams.get('page')).toBe('1');
  expect(pushed.searchParams.get('limit')).toBe('50');
  expect(pushed.searchParams.get('isActive')).toBe('true');

  await rerenderWithSearchParams(pushed.searchParams);
  const settledCalls = mockUseModelStatsList.mock.calls.filter(
    ([params]) => params.search === 'gpt'
  );
  expect(settledCalls).toHaveLength(1);

  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockPush).toHaveBeenCalledTimes(1);
});

it('does not navigate when typing is reverted before the debounce expires', async () => {
  await rerenderWithSearchParams(new URLSearchParams('search=existing'));
  const input = searchInput();
  expect(input.value).toBe('existing');

  await act(async () => {
    setInputValue(input, 'existing-next');
    setInputValue(input, 'existing');
  });
  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockPush).not.toHaveBeenCalled();
});

it('synchronizes external URL search changes without scheduling navigation', async () => {
  await rerenderWithSearchParams(new URLSearchParams('search=alpha'));
  expect(searchInput().value).toBe('alpha');

  await rerenderWithSearchParams(new URLSearchParams('search=beta&page=2'));
  expect(searchInput().value).toBe('beta');

  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockPush).not.toHaveBeenCalled();
});

it('clears a non-empty search via the Clear button and resets to page 1', async () => {
  await rerenderWithSearchParams(
    new URLSearchParams('search=claude&page=3&limit=50&isActive=true')
  );

  await act(async () => {
    clearButton().click();
  });

  expect(mockPush).toHaveBeenCalledTimes(1);
  const pushed = parsedPushUrl();
  expect(pushed.searchParams.has('search')).toBe(false);
  expect(pushed.searchParams.get('page')).toBe('1');
  expect(pushed.searchParams.get('limit')).toBe('50');
  expect(pushed.searchParams.get('isActive')).toBe('true');
});

it('clears a non-empty search via Escape and skips navigation when already empty', async () => {
  await rerenderWithSearchParams(new URLSearchParams('search=claude&page=3'));
  expect(searchInput().value).toBe('claude');

  await act(async () => {
    pressEscape(searchInput());
  });
  expect(mockPush).toHaveBeenCalledTimes(1);
  const pushed = parsedPushUrl();
  expect(pushed.searchParams.has('search')).toBe(false);
  expect(pushed.searchParams.get('page')).toBe('1');

  await rerenderWithSearchParams(pushed.searchParams);
  expect(searchInput().value).toBe('');

  await act(async () => {
    pressEscape(searchInput());
  });
  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockPush).toHaveBeenCalledTimes(1);
});

it('preserves keystrokes typed after a debounced push before navigation settles', async () => {
  const input = searchInput();
  await act(async () => {
    setInputValue(input, 'gpt');
  });
  await advanceTimers(DEBOUNCE_MS);
  expect(mockPush).toHaveBeenCalledTimes(1);

  await act(async () => {
    setInputValue(input, 'gpt-5');
  });
  expect(searchInput().value).toBe('gpt-5');

  await rerenderWithSearchParams(parsedPushUrl().searchParams);
  expect(searchInput().value).toBe('gpt-5');

  await advanceTimers(DEBOUNCE_MS);
  expect(mockPush).toHaveBeenCalledTimes(2);
  expect(parsedPushUrl(1).searchParams.get('search')).toBe('gpt-5');
});

it('reconciles a clear issued while a typed push is still settling', async () => {
  const input = searchInput();
  await act(async () => {
    setInputValue(input, 'abc');
  });
  await advanceTimers(DEBOUNCE_MS);
  expect(mockPush).toHaveBeenCalledTimes(1);
  expect(parsedPushUrl().searchParams.get('search')).toBe('abc');

  await act(async () => {
    clearButton().click();
  });
  expect(searchInput().value).toBe('');
  expect(mockPush).toHaveBeenCalledTimes(1);

  await rerenderWithSearchParams(parsedPushUrl().searchParams);
  expect(searchInput().value).toBe('');

  await advanceTimers(DEBOUNCE_MS);
  expect(mockPush).toHaveBeenCalledTimes(2);
  expect(parsedPushUrl(1).searchParams.has('search')).toBe(false);
});

it('does not reschedule a duplicate clear before navigation settles', async () => {
  await rerenderWithSearchParams(new URLSearchParams('search=claude&page=3'));

  await act(async () => {
    clearButton().click();
  });
  expect(mockPush).toHaveBeenCalledTimes(1);

  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockPush).toHaveBeenCalledTimes(1);

  await rerenderWithSearchParams(parsedPushUrl().searchParams);
  expect(searchInput().value).toBe('');
  await advanceTimers(DEBOUNCE_MS * 2);
  expect(mockPush).toHaveBeenCalledTimes(1);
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
  expect(mockPush).not.toHaveBeenCalled();
});
