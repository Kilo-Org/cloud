import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WebhookTriggersListContent as WebhookTriggersListContentComponent } from './WebhookTriggersListContent';
import type { DeleteTriggerDialog as DeleteTriggerDialogComponent } from '@/components/webhook-triggers/DeleteTriggerDialog';

const mockDeleteTrigger = jest.fn();
let mockTableProps: { onDelete: (triggerId: string, githubRepo: string) => void } | null = null;

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock('lucide-react', () => ({
  Loader2: () => null,
  X: () => null,
}));
jest.mock('@/lib/webhook-routes', () => ({
  getWebhookRoutes: () => ({
    create: '/webhooks/new',
    edit: (id: string) => `/webhooks/${id}`,
  }),
}));
jest.mock('@/components/webhook-triggers', () => {
  const passThrough = () => null;
  const { DeleteTriggerDialog } = jest.requireActual<{
    DeleteTriggerDialog: typeof DeleteTriggerDialogComponent;
  }>('@/components/webhook-triggers/DeleteTriggerDialog');
  return {
    useWebhookTriggers: () => ({
      triggers: [
        {
          triggerId: 'trigger-1',
          githubRepo: 'org/repo',
          isActive: true,
          activationMode: 'webhook',
          cronExpression: null,
          cronTimezone: null,
          canRun: false,
          inboundUrl: 'https://example.test/hook',
        },
      ],
      isLoading: false,
      isError: false,
      error: null,
      refetch: jest.fn(),
      deleteTrigger: mockDeleteTrigger,
      isDeleting: false,
    }),
    useInvokeWebhookTrigger: () => ({
      invokeTrigger: jest.fn(),
      isInvoking: false,
      invokingTriggerId: null,
    }),
    useGitHubIntegration: () => ({ isIntegrationMissing: false, errorMessage: null }),
    WebhookTriggersHeader: passThrough,
    StatusFilter: passThrough,
    TriggersTable: (props: { onDelete: (triggerId: string, githubRepo: string) => void }) => {
      mockTableProps = props;
      return null;
    },
    TriggersEmptyState: passThrough,
    TriggersLoadingState: passThrough,
    TriggersErrorState: passThrough,
    GitHubIntegrationRequired: passThrough,
    DeleteTriggerDialog,
    InvokeTriggerDialog: passThrough,
  };
});

const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
let WebhookTriggersListContent: typeof WebhookTriggersListContentComponent;

beforeAll(() => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

type LinkedomDocument = Document & {
  createElement: (tagName: string) => HTMLElement;
};

type DomEnvironment = {
  window: typeof globalThis;
  document: LinkedomDocument;
  container: HTMLElement;
  root: Root;
  activeElement: () => HTMLElement | null;
};

const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
let environment: DomEnvironment | null = null;
let restoreElementPrototype: (() => void) | null = null;

beforeEach(async () => {
  jest.clearAllMocks();
  mockTableProps = null;

  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: LinkedomDocument };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');

  let activeElement: HTMLElement | null = null;
  const HTMLElementCtor = window.HTMLElement as typeof HTMLElement;
  const originalFocus = HTMLElementCtor.prototype.focus;
  const originalBlur = HTMLElementCtor.prototype.blur;
  const originalTabIndex = Object.getOwnPropertyDescriptor(HTMLElementCtor.prototype, 'tabIndex');
  const focusElement = (element: HTMLElement) => {
    const previous = activeElement;
    activeElement = element;
    if (previous && previous !== element) {
      const focusOut = new window.Event('focusout', { bubbles: true });
      Object.defineProperty(focusOut, 'relatedTarget', { value: element });
      previous.dispatchEvent(focusOut);
    }
    element.dispatchEvent(new window.Event('focus'));
    const focusIn = new window.Event('focusin', { bubbles: true });
    Object.defineProperty(focusIn, 'relatedTarget', { value: previous });
    element.dispatchEvent(focusIn);
  };
  HTMLElementCtor.prototype.focus = function (this: HTMLElement) {
    focusElement(this);
  };
  HTMLElementCtor.prototype.blur = function (this: HTMLElement) {
    if (activeElement === this) activeElement = document.body;
  };
  Object.defineProperty(HTMLElementCtor.prototype, 'tabIndex', {
    configurable: true,
    get(this: HTMLElement) {
      const explicit = this.getAttribute('tabindex');
      if (explicit !== null) return Number(explicit);
      if (this.hasAttribute('disabled')) return -1;
      if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(this.tagName)) return 0;
      if (this.tagName === 'A' && this.hasAttribute('href')) return 0;
      return -1;
    },
    set(this: HTMLElement, value: number) {
      this.setAttribute('tabindex', String(value));
    },
  });
  restoreElementPrototype = () => {
    HTMLElementCtor.prototype.focus = originalFocus;
    HTMLElementCtor.prototype.blur = originalBlur;
    if (originalTabIndex) {
      Object.defineProperty(HTMLElementCtor.prototype, 'tabIndex', originalTabIndex);
    }
  };
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => activeElement,
  });

  // linkedom ignores TreeWalker's acceptNode filter, which Radix FocusScope uses
  // to find tabbable elements for the dialog's Tab trap.
  Object.defineProperty(document, 'createTreeWalker', {
    configurable: true,
    value: (
      root: Node,
      _whatToShow?: number,
      filter?: { acceptNode?: (node: Element) => number }
    ) => {
      const nodes: Element[] = [];
      const collect = (node: Node) => {
        for (const child of Array.from(node.childNodes)) {
          if (child.nodeType === 1) {
            const element = child as Element;
            const accepted = filter?.acceptNode ? filter.acceptNode(element) : 1;
            if (accepted === 1) nodes.push(element);
            collect(element);
          }
        }
      };
      collect(root);
      let index = -1;
      return {
        get currentNode() {
          return index >= 0 ? nodes[index] : root;
        },
        nextNode() {
          index += 1;
          return index < nodes.length ? nodes[index] : null;
        },
      };
    },
  });

  const globals = {
    window,
    document,
    React,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MutationObserver: window.MutationObserver,
    NodeFilter: {
      SHOW_ELEMENT: 1,
      SHOW_TEXT: 4,
      SHOW_ALL: 0xffffffff,
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
      FILTER_SKIP: 3,
    },
    getComputedStyle: () => ({
      visibility: 'visible',
      display: 'block',
      animationName: 'none',
    }),
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(callback, 0),
    cancelAnimationFrame: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(globals)) {
    previousGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing root container');
  const root = createRoot(container);
  environment = {
    window,
    document,
    container,
    root,
    activeElement: () => activeElement,
  };

  ({ WebhookTriggersListContent } = await import('./WebhookTriggersListContent'));
  await act(async () => {
    root.render(createElement(WebhookTriggersListContent, { organizationId: 'org_123' }));
  });
});

afterEach(async () => {
  if (environment) {
    await act(async () => environment?.root.unmount());
    environment = null;
  }
  restoreElementPrototype?.();
  restoreElementPrototype = null;
  for (const [name, descriptor] of previousGlobals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  previousGlobals.clear();
});

async function flushFocusRestoration() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

function dispatchKey(key: string, options: { shiftKey?: boolean } = {}) {
  if (!environment) throw new Error('Missing DOM environment');
  const event = new environment.window.Event('keydown', {
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, 'key', { value: key });
  Object.defineProperty(event, 'shiftKey', { value: Boolean(options.shiftKey) });
  Object.defineProperty(event, 'altKey', { value: false });
  Object.defineProperty(event, 'ctrlKey', { value: false });
  Object.defineProperty(event, 'metaKey', { value: false });
  const target = environment.document.activeElement ?? environment.document;
  target.dispatchEvent(event);
  return event;
}

function createOpener() {
  if (!environment) throw new Error('Missing DOM environment');
  const opener = environment.document.createElement('button');
  opener.textContent = 'Delete trigger';
  opener.setAttribute('type', 'button');
  environment.container.firstElementChild?.appendChild(opener);
  opener.focus();
  return opener;
}

async function openDeleteDialog() {
  if (!environment) throw new Error('Missing DOM environment');
  const opener = createOpener();
  await act(async () => {
    mockTableProps?.onDelete('trigger-1', 'org/repo');
  });
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  const dialog = environment.document.querySelector('[role="dialog"]') as HTMLElement | null;
  if (!dialog) throw new Error('Missing delete dialog');
  return { opener, dialog };
}

function assertAccessibleDialog(document: LinkedomDocument, dialog: HTMLElement) {
  const labelId = dialog.getAttribute('aria-labelledby');
  const descriptionId = dialog.getAttribute('aria-describedby');
  expect(labelId).toBeTruthy();
  expect(descriptionId).toBeTruthy();
  expect(document.getElementById(labelId ?? '')?.textContent?.trim()).toBe('Delete Trigger');
  expect(document.getElementById(descriptionId ?? '')?.textContent?.trim()).toContain(
    'Are you sure you want to delete'
  );

  for (const button of Array.from(dialog.querySelectorAll('button'))) {
    const name = button.getAttribute('aria-label') ?? button.textContent?.trim();
    expect(name).toBeTruthy();
  }
  expect(dialog.querySelectorAll('[aria-hidden="true"] [tabindex="0"]')).toHaveLength(0);
}

describe('WebhookTriggersListContent delete focus restoration', () => {
  it('moves focus to the page container when confirmed deletion unmounts the opener', async () => {
    if (!environment) throw new Error('Missing DOM environment');
    const { opener, dialog } = await openDeleteDialog();
    assertAccessibleDialog(environment.document, dialog);

    const pageContainer = environment.container.firstElementChild as HTMLElement;
    expect(pageContainer.getAttribute('tabindex')).toBe('-1');
    expect(pageContainer.className).toContain('flex');
    expect(pageContainer.className).toContain('flex-col');
    expect(pageContainer.className).toContain('gap-6');

    const deleteButton = Array.from(dialog.querySelectorAll('button')).find(
      button => button.textContent?.trim() === 'Delete'
    );
    if (!deleteButton) throw new Error('Missing Delete button');
    // The list refetch unmounts the deleted row before the dialog's close
    // animation completes, so the opener is gone when focus is restored.
    opener.remove();
    await act(async () => {
      deleteButton.click();
    });
    await flushFocusRestoration();

    expect(mockDeleteTrigger).toHaveBeenCalledWith('trigger-1');
    expect(environment.activeElement()).toBe(pageContainer);
    expect(environment.document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('moves focus to the page container when confirmed deletion keeps the opener connected', async () => {
    if (!environment) throw new Error('Missing DOM environment');
    const { opener, dialog } = await openDeleteDialog();
    const pageContainer = environment.container.firstElementChild as HTMLElement;

    const deleteButton = Array.from(dialog.querySelectorAll('button')).find(
      button => button.textContent?.trim() === 'Delete'
    );
    if (!deleteButton) throw new Error('Missing Delete button');
    // The row is removed by a later refetch, so at close time the opener is
    // still connected. Focus must not land on the row action that is about to
    // unmount.
    expect(opener.isConnected).toBe(true);
    await act(async () => {
      deleteButton.click();
    });
    await flushFocusRestoration();

    expect(mockDeleteTrigger).toHaveBeenCalledWith('trigger-1');
    expect(environment.activeElement()).toBe(pageContainer);
    expect(environment.activeElement()).not.toBe(opener);
    expect(environment.document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('traps Tab inside the dialog and restores focus to the opener on Escape', async () => {
    if (!environment) throw new Error('Missing DOM environment');
    const { opener, dialog } = await openDeleteDialog();
    assertAccessibleDialog(environment.document, dialog);

    const tabbable = Array.from(dialog.querySelectorAll('button'));
    const first = tabbable[0];
    const last = tabbable[tabbable.length - 1];
    first.focus();
    expect(environment.activeElement()).toBe(first);

    await act(async () => {
      dispatchKey('Tab', { shiftKey: true });
    });
    expect(environment.activeElement()).toBe(last);

    await act(async () => {
      dispatchKey('Tab');
    });
    expect(environment.activeElement()).toBe(first);

    await act(async () => {
      dispatchKey('Escape');
    });
    await flushFocusRestoration();

    expect(environment.document.querySelector('[role="dialog"]')).toBeNull();
    expect(environment.activeElement()).toBe(opener);
  });

  it('falls back to the page container when cancelling after the opener disconnects', async () => {
    if (!environment) throw new Error('Missing DOM environment');
    const { opener } = await openDeleteDialog();
    const pageContainer = environment.container.firstElementChild as HTMLElement;

    opener.remove();
    await act(async () => {
      dispatchKey('Escape');
    });
    await flushFocusRestoration();

    expect(environment.activeElement()).toBe(pageContainer);
    expect(environment.document.querySelector('[role="dialog"]')).toBeNull();
  });
});
