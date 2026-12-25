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
import React, { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const mockAlertDialog: {
  onOpenChange: ((open: boolean) => void) | undefined;
  openHistory: boolean[];
  renderWhenClosed: boolean;
} = {
  onOpenChange: undefined,
  openHistory: [],
  renderWhenClosed: false,
};

jest.mock('@/components/ui/alert-dialog', () => {
  const container = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    AlertDialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: React.ReactNode;
    }) => {
      mockAlertDialog.onOpenChange = onOpenChange;
      mockAlertDialog.openHistory.push(open ?? false);
      if (open) return createElement('div', { 'data-alert-dialog': '' }, children);
      return mockAlertDialog.renderWhenClosed
        ? createElement('div', { 'data-alert-dialog-closed': '' }, children)
        : null;
    },
    AlertDialogContent: container,
    AlertDialogHeader: container,
    AlertDialogFooter: container,
    AlertDialogTitle: ({ children }: { children?: React.ReactNode }) =>
      createElement('h2', { 'data-dialog-title': '' }, children),
    AlertDialogDescription: container,
    AlertDialogCancel: ({ children }: { children?: React.ReactNode }) =>
      createElement(
        'button',
        { 'data-cancel': '', onClick: () => mockAlertDialog.onOpenChange?.(false) },
        children
      ),
    AlertDialogAction: ({
      children,
      onClick,
      variant,
    }: {
      children?: React.ReactNode;
      onClick?: React.MouseEventHandler<HTMLButtonElement>;
      variant?: string;
    }) =>
      createElement(
        'button',
        {
          'data-confirm': '',
          'data-variant': variant,
          onClick,
        },
        children
      ),
  };
});

type ConfirmFn = (options: {
  title: string;
  description?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  queue?: boolean;
}) => Promise<boolean>;

let ConfirmProvider: React.ComponentType<{ children: React.ReactNode }>;
let useConfirm: () => ConfirmFn;

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('Confirm test root missing');
  return {
    container: container as HTMLElement,
    restore: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function Harness({ onReady }: { onReady: (confirm: ConfirmFn) => void }) {
  const confirm = useConfirm();
  useEffect(() => {
    onReady(confirm);
  }, [confirm, onReady]);
  return null;
}

describe('ConfirmProvider', () => {
  let container: HTMLElement;
  let restoreDom: () => void;
  let root: Root | undefined;

  beforeAll(async () => {
    const dom = installDom();
    container = dom.container;
    restoreDom = dom.restore;
    ({ ConfirmProvider, useConfirm } = await import('./confirm'));
  });

  afterAll(() => {
    restoreDom();
  });

  beforeEach(() => {
    mockAlertDialog.onOpenChange = undefined;
    mockAlertDialog.openHistory = [];
    mockAlertDialog.renderWhenClosed = false;
    container.replaceChildren();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
  });

  async function renderProvider() {
    let confirm: ConfirmFn | undefined;
    const onReady = (value: ConfirmFn) => {
      confirm = value;
    };
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(ConfirmProvider, null, createElement(Harness, { onReady })));
    });
    if (!confirm) throw new Error('confirm() not provided');
    return confirm;
  }

  function getConfirmButton() {
    const button = container.querySelector<HTMLButtonElement>('[data-confirm]');
    if (!button) throw new Error('Confirm button missing');
    return button;
  }

  function getCancelButton() {
    const button = container.querySelector<HTMLButtonElement>('[data-cancel]');
    if (!button) throw new Error('Cancel button missing');
    return button;
  }

  function getTitle() {
    return container.querySelector('[data-dialog-title]')?.textContent;
  }

  it('resolves true on confirm and false on cancel', async () => {
    const confirm = await renderProvider();

    let confirmed: boolean | undefined;
    await act(async () => {
      void confirm({ title: 'Disconnect?' }).then(value => {
        confirmed = value;
      });
    });
    expect(getTitle()).toBe('Disconnect?');

    await act(async () => {
      getConfirmButton().click();
    });
    expect(confirmed).toBe(true);
    expect(getTitle()).toBeUndefined();

    let cancelled: boolean | undefined;
    await act(async () => {
      void confirm({ title: 'Delete?', destructive: true }).then(value => {
        cancelled = value;
      });
    });
    expect(getTitle()).toBe('Delete?');

    await act(async () => {
      getCancelButton().click();
    });
    expect(cancelled).toBe(false);
    expect(getTitle()).toBeUndefined();
  });

  it('promotes queued prompts synchronously in FIFO order without a closed frame', async () => {
    const confirm = await renderProvider();
    const results: Record<string, boolean | undefined> = {};

    await act(async () => {
      void confirm({ title: 'A' }).then(value => {
        results.A = value;
      });
      void confirm({ title: 'B', queue: true }).then(value => {
        results.B = value;
      });
      void confirm({ title: 'C', queue: true }).then(value => {
        results.C = value;
      });
    });
    expect(getTitle()).toBe('A');

    mockAlertDialog.openHistory = [];
    const firstButton = getConfirmButton();
    await act(async () => {
      firstButton.click();
    });
    expect(results.A).toBe(true);
    expect(getTitle()).toBe('B');
    expect(mockAlertDialog.openHistory).toEqual([true]);
    const secondButton = getConfirmButton();
    expect(secondButton).not.toBe(firstButton);

    mockAlertDialog.openHistory = [];
    await act(async () => {
      secondButton.click();
    });
    expect(results.B).toBe(true);
    expect(getTitle()).toBe('C');
    expect(mockAlertDialog.openHistory).toEqual([true]);

    await act(async () => {
      getCancelButton().click();
    });
    expect(results.C).toBe(false);
    expect(getTitle()).toBeUndefined();
  });

  it('requires a fresh activation click when a double-click promotes the next queued prompt', async () => {
    const confirm = await renderProvider();
    const results: Record<string, boolean | undefined> = {};

    await act(async () => {
      void confirm({ title: 'Delete A?', destructive: true }).then(value => {
        results.A = value;
      });
      void confirm({ title: 'Delete B?', queue: true, destructive: true }).then(value => {
        results.B = value;
      });
    });
    expect(getTitle()).toBe('Delete A?');

    const firstClick = new Event('click', { bubbles: true, cancelable: true });
    Object.assign(firstClick, { detail: 1 });
    await act(async () => {
      getConfirmButton().dispatchEvent(firstClick);
    });
    expect(results.A).toBe(true);
    expect(getTitle()).toBe('Delete B?');
    expect(results.B).toBeUndefined();

    const promotedButton = getConfirmButton();
    const secondClick = new Event('click', { bubbles: true, cancelable: true });
    Object.assign(secondClick, { detail: 2 });
    await act(async () => {
      promotedButton.dispatchEvent(secondClick);
    });
    expect(results.B).toBeUndefined();
    expect(getTitle()).toBe('Delete B?');

    const freshClick = new Event('click', { bubbles: true, cancelable: true });
    Object.assign(freshClick, { detail: 1 });
    await act(async () => {
      getConfirmButton().dispatchEvent(freshClick);
    });
    expect(results.B).toBe(true);
    expect(getTitle()).toBeUndefined();
  });

  it('promotes the next queued prompt before a synchronous replacement confirms', async () => {
    const confirm = await renderProvider();
    let aResult: boolean | undefined;
    let bResult: boolean | undefined;
    let dResult: boolean | undefined;

    await act(async () => {
      void confirm({ title: 'A' }).then(value => {
        aResult = value;
      });
      void confirm({ title: 'B', queue: true }).then(value => {
        bResult = value;
      });
    });
    expect(getTitle()).toBe('A');

    await act(async () => {
      getCancelButton().click();
    });
    expect(aResult).toBe(false);
    expect(bResult).toBeUndefined();
    expect(getTitle()).toBe('B');

    await act(async () => {
      void confirm({ title: 'D' }).then(value => {
        dResult = value;
      });
    });
    expect(bResult).toBe(false);
    expect(getTitle()).toBe('D');
    expect(dResult).toBeUndefined();

    await act(async () => {
      getConfirmButton().click();
    });
    expect(dResult).toBe(true);
    expect(getTitle()).toBeUndefined();
  });

  it('replaces the active prompt without disturbing already queued prompts', async () => {
    const confirm = await renderProvider();
    const results: Record<string, boolean | undefined> = {};

    await act(async () => {
      void confirm({ title: 'A' }).then(value => {
        results.A = value;
      });
      void confirm({ title: 'B', queue: true }).then(value => {
        results.B = value;
      });
      void confirm({ title: 'C' }).then(value => {
        results.C = value;
      });
    });
    expect(results.A).toBe(false);
    expect(getTitle()).toBe('C');
    expect(results.B).toBeUndefined();

    await act(async () => {
      getConfirmButton().click();
    });
    expect(results.C).toBe(true);
    expect(getTitle()).toBe('B');
    expect(results.B).toBeUndefined();

    await act(async () => {
      getCancelButton().click();
    });
    expect(results.B).toBe(false);
    expect(getTitle()).toBeUndefined();
  });

  it('keeps the settled prompt rendered while the dialog closes', async () => {
    const confirm = await renderProvider();
    mockAlertDialog.renderWhenClosed = true;
    let result: boolean | undefined;

    await act(async () => {
      void confirm({ title: 'Close me', confirmLabel: 'Yes', destructive: true }).then(value => {
        result = value;
      });
    });
    expect(getTitle()).toBe('Close me');

    await act(async () => {
      getConfirmButton().click();
    });
    expect(result).toBe(true);
    expect(container.querySelector('[data-alert-dialog-closed]')).not.toBeNull();
    expect(mockAlertDialog.openHistory.at(-1)).toBe(false);
    expect(getTitle()).toBe('Close me');
    expect(getConfirmButton().textContent).toBe('Yes');
    expect(getConfirmButton().getAttribute('data-variant')).toBe('destructive');
  });

  it('resolves active and queued prompts false when the provider unmounts', async () => {
    const confirm = await renderProvider();
    let activeResult: boolean | undefined;
    let queuedResult: boolean | undefined;

    await act(async () => {
      void confirm({ title: 'A' }).then(value => {
        activeResult = value;
      });
      void confirm({ title: 'B', queue: true }).then(value => {
        queuedResult = value;
      });
    });
    expect(getTitle()).toBe('A');

    await act(async () => {
      root?.unmount();
      root = undefined;
    });
    expect(activeResult).toBe(false);
    expect(queuedResult).toBe(false);
  });
});
