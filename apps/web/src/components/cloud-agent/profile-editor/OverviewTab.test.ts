import React, { act, createElement, type ComponentProps } from 'react';
import { createRequire } from 'node:module';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { toast } from 'sonner';
import { OverviewTab } from './OverviewTab';

Object.assign(globalThis, { React });

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
const mockToast = toast as unknown as { success: jest.Mock; error: jest.Mock };

type Props = ComponentProps<typeof OverviewTab>;

function renderOverview(lastUsedAt: string | null) {
  return renderToStaticMarkup(
    createElement(OverviewTab, {
      profile: {
        id: 'profile-1',
        name: 'My Profile',
        description: null,
        isDefault: false,
        createdAt: '2026-04-29T00:00:00.000Z',
        updatedAt: '2026-04-29T00:00:00.000Z',
        lastUsedAt,
        varCount: 0,
        commandCount: 0,
        mcpServerCount: 0,
        skillCount: 0,
        agentCount: 0,
        kiloCommandCount: 0,
        instructionCount: 0,
      },
      ownerType: 'user',
      isEffectiveDefault: false,
      mutations: {} as Props['mutations'],
      onDelete: () => {},
      isDeleting: false,
      readOnly: true,
    })
  );
}

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: Record<string, unknown>;
    document: Document;
  };
};

type DomWindow = {
  HTMLElement: typeof HTMLElement;
  HTMLInputElement: typeof HTMLInputElement;
  Element: typeof Element;
  Node: typeof Node;
  Event: typeof Event;
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromNext = createRequire(require.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const domWindow = window as unknown as DomWindow;
  document.oninput = null;
  const replacements = {
    React,
    window,
    document,
    HTMLElement: domWindow.HTMLElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    Element: domWindow.Element,
    Node: domWindow.Node,
    Event: domWindow.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const container = document.getElementById('root');
  if (!container) throw new Error('Test root missing');
  const previous = new Map(
    Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globals, key)])
  );
  Object.assign(globals, replacements);
  return {
    container,
    cleanup: () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else Reflect.deleteProperty(globals, key);
      }
    },
  };
}

async function mountOverviewTab(
  mutations: Props['mutations']
): Promise<{ container: HTMLElement; cleanup: () => void }> {
  const dom = installDom();
  try {
    const [{ createRoot }, { OverviewTab: ClientOverviewTab }] = await Promise.all([
      import('react-dom/client'),
      import('./OverviewTab'),
    ]);
    const root: Root = createRoot(dom.container);
    await act(() =>
      root.render(
        createElement(ClientOverviewTab, {
          profile: {
            id: 'profile-1',
            name: 'My Profile',
            description: null,
            isDefault: false,
            createdAt: '2026-04-29T00:00:00.000Z',
            updatedAt: '2026-04-29T00:00:00.000Z',
            lastUsedAt: null,
            varCount: 0,
            commandCount: 0,
            mcpServerCount: 0,
            skillCount: 0,
            agentCount: 0,
            kiloCommandCount: 0,
            instructionCount: 0,
          },
          ownerType: 'user',
          isEffectiveDefault: false,
          mutations,
          onDelete: () => {},
          isDeleting: false,
        })
      )
    );
    return {
      container: dom.container,
      cleanup: () => {
        try {
          act(() => root.unmount());
        } finally {
          dom.cleanup();
        }
      },
    };
  } catch (error) {
    dom.cleanup();
    throw error;
  }
}

describe('OverviewTab last used', () => {
  afterEach(() => jest.useRealTimers());

  it('shows relative usage time and an exact timestamp', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-04-29T02:00:00.000Z'));

    const markup = renderOverview('2026-04-29T00:00:00.000Z');

    expect(markup).toContain('Last used');
    expect(markup).toContain('2 hours ago');
    expect(markup).toContain('dateTime="2026-04-29T00:00:00.000Z"');
    expect(markup).toContain(`title="${new Date('2026-04-29T00:00:00.000Z').toLocaleString()}"`);
    expect(markup).not.toContain('No recorded usage');
  });

  it('does not imply an unused profile when usage history is unavailable', () => {
    const markup = renderOverview(null);

    expect(markup).toContain('No recorded usage');
    expect(markup).toContain('Older sessions may not be recorded.');
    expect(markup).not.toContain('<time');
  });
});

describe('OverviewTab auto-save failures', () => {
  beforeEach(() => {
    mockToast.success.mockClear();
    mockToast.error.mockClear();
  });

  it('reverts the field and shows a single error toast when auto-save rejects', async () => {
    const updateProfile = {
      mutateAsync: jest.fn().mockRejectedValue(new Error('Could not save profile')),
    };
    const mounted = await mountOverviewTab({
      updateProfile,
      setAsDefault: { mutateAsync: jest.fn() },
      clearDefault: { mutateAsync: jest.fn() },
    } as unknown as Props['mutations']);

    try {
      const input = mounted.container.querySelector<HTMLInputElement>('input');
      if (!input) throw new Error('Name input missing');
      // linkedom returns null for an omitted input type, which makes React skip
      // its text-input change event handling.
      input.setAttribute('type', 'text');
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      if (!setter) throw new Error('Input value setter missing');

      await act(async () => {
        setter.call(input, 'New Name');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {
        input.dispatchEvent(new Event('focusout', { bubbles: true }));
      });

      expect(updateProfile.mutateAsync).toHaveBeenCalledTimes(1);
      expect(mockToast.error).toHaveBeenCalledTimes(1);
      expect(mockToast.error).toHaveBeenCalledWith('Could not save profile');
      expect(input.value).toBe('My Profile');
      expect(mounted.container.textContent).not.toContain('Saving…');
      expect(mounted.container.textContent).not.toContain('Saved');
    } finally {
      mounted.cleanup();
    }
  });

  it('rejects blank names with a single error toast', async () => {
    const updateProfile = { mutateAsync: jest.fn() };
    const mounted = await mountOverviewTab({
      updateProfile,
      setAsDefault: { mutateAsync: jest.fn() },
      clearDefault: { mutateAsync: jest.fn() },
    } as unknown as Props['mutations']);

    try {
      const input = mounted.container.querySelector<HTMLInputElement>('input');
      if (!input) throw new Error('Name input missing');
      // linkedom returns null for an omitted input type, which makes React skip
      // its text-input change event handling.
      input.setAttribute('type', 'text');
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      if (!setter) throw new Error('Input value setter missing');

      await act(async () => {
        setter.call(input, '   ');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {
        input.dispatchEvent(new Event('focusout', { bubbles: true }));
      });

      expect(updateProfile.mutateAsync).not.toHaveBeenCalled();
      expect(mockToast.error).toHaveBeenCalledTimes(1);
      expect(mockToast.error).toHaveBeenCalledWith('Name is required');
      expect(input.value).toBe('My Profile');
    } finally {
      mounted.cleanup();
    }
  });
});
