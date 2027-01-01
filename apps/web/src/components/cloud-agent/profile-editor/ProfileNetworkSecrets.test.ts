import React, { act, createElement, type ComponentProps } from 'react';
import { createRequire } from 'node:module';
import type { Root } from 'react-dom/client';
import type { ProfileVar } from '@/hooks/useCloudAgentProfiles';
import type { ProfileNetworkSecrets as ProfileNetworkSecretsComponent } from './ProfileNetworkSecrets';

const mockToast = { success: jest.fn(), error: jest.fn() };
let mockBrowserViewer: { status: string; kiloUserId?: string } = { status: 'loading' };
let mockUtsStatus: {
  viewerAttempt: string | null;
  viewerSession: string | null;
} | null = null;

jest.mock('sonner', () => ({ toast: mockToast }));
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockBrowserViewer,
  useUtsBrowserStatus: () => mockUtsStatus,
}));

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

type SaveNetworkSecretsResult = {
  failures: { key: string; message: string }[];
  saved: boolean;
};

type NetworkSecretMutations = ComponentProps<typeof ProfileNetworkSecretsComponent>['mutations'];

function networkSecretMutations(mutateAsync: jest.Mock): NetworkSecretMutations {
  return { saveNetworkSecrets: { mutateAsync } } as unknown as NetworkSecretMutations;
}

function networkVar(key: string): ProfileVar {
  return {
    key,
    value: '',
    isSecret: true,
    delivery: 'network',
    allowedHosts: ['example.com'],
    createdAt: '',
    updatedAt: '',
  };
}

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

async function mountProfileNetworkSecrets(
  mutations: ComponentProps<typeof ProfileNetworkSecretsComponent>['mutations'],
  vars: ProfileVar[]
): Promise<{
  container: HTMLElement;
  root: Root;
  render: (vars: ProfileVar[]) => Promise<void>;
  cleanup: () => void;
}> {
  const dom = installDom();
  try {
    const [{ createRoot }, { ProfileNetworkSecrets }] = await Promise.all([
      import('react-dom/client'),
      import('./ProfileNetworkSecrets'),
    ]);
    const root = createRoot(dom.container);
    const render = async (nextVars: ProfileVar[]) => {
      await act(() =>
        root.render(
          createElement(ProfileNetworkSecrets, {
            profileId: 'test-profile',
            vars: nextVars,
            mutations,
            readOnly: false,
          })
        )
      );
    };
    await render(vars);
    return {
      container: dom.container,
      root,
      render,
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

it('only deletes the selected network secret when the profile refetches during an edit', async () => {
  const saveNetworkSecrets = jest.fn(async () => ({ failures: [], saved: true }));
  const mounted = await mountProfileNetworkSecrets(networkSecretMutations(saveNetworkSecrets), []);
  const click = (label: string) =>
    act(async () => {
      const button = Array.from(mounted.container.querySelectorAll('button')).find(
        element => element.textContent === label
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      button.click();
    });

  try {
    const original = networkVar('ORIGINAL_TOKEN');
    await mounted.render([original]);
    await click('Delete');
    await mounted.render([original, networkVar('NEW_TOKEN')]);
    await click('Save network secrets');

    expect(saveNetworkSecrets.mock.calls).toEqual([
      [
        {
          profileId: 'test-profile',
          organizationId: undefined,
          changes: [{ key: 'ORIGINAL_TOKEN', delete: true }],
        },
      ],
    ]);
  } finally {
    mounted.cleanup();
  }
});

it('shows human-readable validation errors when submitting an empty network secret form', async () => {
  const mounted = await mountProfileNetworkSecrets(
    networkSecretMutations(jest.fn(async () => ({ failures: [], saved: true }))),
    []
  );
  const click = (label: string) =>
    act(async () => {
      const button = Array.from(mounted.container.querySelectorAll('button')).find(
        element => element.textContent === label
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      button.click();
    });
  const changeInput = (index: number, value: string) =>
    act(async () => {
      const input = mounted.container.querySelectorAll<HTMLInputElement>('input')[index];
      if (!input) throw new Error(`Missing input at index ${index}`);
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      if (!setter) throw new Error('Input value setter missing');
      if (input.getAttribute('type') === null) input.setAttribute('type', 'text');
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  const alertText = () => mounted.container.querySelector('[role="alert"]')?.textContent ?? null;

  try {
    await click('Add network secret');
    expect(alertText()).toBe('Variable name is required.');
    expect(alertText()).not.toContain('Too small');

    await changeInput(0, 'NPM_TOKEN');
    await changeInput(1, 'synthetic-secret');
    await click('Add network secret');
    expect(alertText()).toBe('Enter at least one allowed domain.');
    expect(alertText()).not.toContain('Too small');
  } finally {
    mounted.cleanup();
  }
});

it('saves deletes and upserts in one batch and retries only failed values', async () => {
  const saveNetworkSecrets = jest
    .fn<Promise<SaveNetworkSecretsResult>, [unknown]>()
    .mockResolvedValueOnce({
      failures: [{ key: 'NEW_TOKEN', message: 'Could not save this network secret.' }],
      saved: true,
    })
    .mockResolvedValueOnce({ failures: [], saved: true });
  const mounted = await mountProfileNetworkSecrets(networkSecretMutations(saveNetworkSecrets), []);
  const click = (label: string) =>
    act(async () => {
      const button = Array.from(mounted.container.querySelectorAll('button')).find(
        element => element.textContent === label
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      button.click();
    });
  const changeInput = (index: number, value: string) =>
    act(async () => {
      const input = mounted.container.querySelectorAll<HTMLInputElement>('input')[index];
      if (!input) throw new Error(`Missing input at index ${index}`);
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      if (!setter) throw new Error('Input value setter missing');
      if (input.getAttribute('type') === null) input.setAttribute('type', 'text');
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  const flush = () =>
    act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

  try {
    await mounted.render([networkVar('OLD_TOKEN')]);
    await click('Delete');
    await changeInput(0, 'NEW_TOKEN');
    await changeInput(1, 'synthetic-new');
    await changeInput(2, 'new.example.com');
    await click('Add network secret');
    await click('Save network secrets');
    await flush();

    expect(saveNetworkSecrets).toHaveBeenCalledTimes(1);
    expect(saveNetworkSecrets.mock.calls[0]?.[0]).toEqual({
      profileId: 'test-profile',
      organizationId: undefined,
      changes: [
        { key: 'OLD_TOKEN', delete: true },
        {
          key: 'NEW_TOKEN',
          value: 'synthetic-new',
          allowedHosts: ['new.example.com'],
          locations: ['header'],
        },
      ],
    });

    await click('Save network secrets');
    await flush();

    expect(saveNetworkSecrets).toHaveBeenCalledTimes(2);
    expect(saveNetworkSecrets.mock.calls[1]?.[0]).toEqual({
      profileId: 'test-profile',
      organizationId: undefined,
      changes: [
        {
          key: 'NEW_TOKEN',
          value: 'synthetic-new',
          allowedHosts: ['new.example.com'],
          locations: ['header'],
        },
      ],
    });
  } finally {
    mounted.cleanup();
  }
});

it('surfaces unexpected save rejections and re-enables saving', async () => {
  mockToast.error.mockReset();
  const saveNetworkSecrets = jest
    .fn<Promise<SaveNetworkSecretsResult>, [unknown]>()
    .mockRejectedValueOnce(new Error('Network offline'));
  const mounted = await mountProfileNetworkSecrets(networkSecretMutations(saveNetworkSecrets), []);
  const click = (label: string) =>
    act(async () => {
      const button = Array.from(mounted.container.querySelectorAll('button')).find(
        element => element.textContent === label
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      button.click();
    });
  const flush = () =>
    act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  const saveButton = () =>
    Array.from(mounted.container.querySelectorAll('button')).find(
      element => element.textContent === 'Save network secrets'
    );

  try {
    await mounted.render([networkVar('OLD_TOKEN')]);
    await click('Delete');
    await click('Save network secrets');
    await flush();

    expect(mockToast.error).toHaveBeenCalledWith('Network offline');
    expect(saveButton()?.disabled).toBe(false);
  } finally {
    mounted.cleanup();
  }
});

it('clears network secret drafts and blocks saving on a peer sign-out notice', async () => {
  const saveNetworkSecrets = jest.fn(async () => ({ failures: [], saved: true }));
  const mounted = await mountProfileNetworkSecrets(networkSecretMutations(saveNetworkSecrets), []);
  const click = (label: string) =>
    act(async () => {
      const button = Array.from(mounted.container.querySelectorAll('button')).find(
        element => element.textContent === label
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      button.click();
    });
  const changeInput = (index: number, value: string) =>
    act(async () => {
      const input = mounted.container.querySelectorAll<HTMLInputElement>('input')[index];
      if (!input) throw new Error(`Missing input at index ${index}`);
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      if (!setter) throw new Error('Input value setter missing');
      if (input.getAttribute('type') === null) input.setAttribute('type', 'text');
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  const dispatchStorage = (
    key: string | null,
    newValue: string | null,
    storageArea: unknown = null
  ) =>
    act(async () => {
      const event = new window.Event('storage');
      Object.assign(event, { key, newValue, storageArea });
      window.dispatchEvent(event);
    });
  const saveButton = () =>
    Array.from(mounted.container.querySelectorAll('button')).find(
      element => element.textContent === 'Save network secrets'
    );

  try {
    await mounted.render([networkVar('ORIGINAL_TOKEN')]);
    await changeInput(0, 'NEW_TOKEN');
    await changeInput(1, 'synthetic-new');
    await changeInput(2, 'new.example.com');
    await click('Add network secret');
    await changeInput(0, 'DRAFT_TOKEN');
    await changeInput(1, 'synthetic-draft');
    expect(saveButton()).toBeTruthy();

    await dispatchStorage('unrelated-key', 'changed');
    await dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signin' } })
    );
    await dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
      {}
    );
    expect(saveButton()).toBeTruthy();
    expect(mounted.container.textContent).toContain('ORIGINAL_TOKEN');
    expect(mounted.container.textContent).toContain('NEW_TOKEN');
    expect(mounted.container.querySelectorAll('input')[0]?.value).toBe('DRAFT_TOKEN');

    await dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signout' } })
    );

    expect(mounted.container.querySelector('fieldset')?.hasAttribute('disabled')).toBe(true);
    expect(mounted.container.textContent).not.toContain('ORIGINAL_TOKEN');
    expect(mounted.container.textContent).not.toContain('NEW_TOKEN');
    expect(mounted.container.querySelectorAll('input')).toHaveLength(0);
    expect(saveButton()).toBeUndefined();
    expect(saveNetworkSecrets).not.toHaveBeenCalled();
  } finally {
    mounted.cleanup();
  }
});

it('clears network secret drafts when the resolved viewer account changes', async () => {
  mockBrowserViewer = { status: 'authenticated', kiloUserId: 'first' };
  mockUtsStatus = { viewerAttempt: 'attempt-1', viewerSession: 'uts:first' };
  const saveNetworkSecrets = jest.fn(async () => ({ failures: [], saved: true }));
  const mounted = await mountProfileNetworkSecrets(networkSecretMutations(saveNetworkSecrets), [
    networkVar('ORIGINAL_TOKEN'),
  ]);
  const click = (label: string) =>
    act(async () => {
      const button = Array.from(mounted.container.querySelectorAll('button')).find(
        element => element.textContent === label
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      button.click();
    });
  const saveButton = () =>
    Array.from(mounted.container.querySelectorAll('button')).find(
      element => element.textContent === 'Save network secrets'
    );

  try {
    await click('Delete');
    expect(saveButton()).toBeTruthy();

    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'second' };
    mockUtsStatus = { viewerAttempt: 'attempt-2', viewerSession: 'uts:second' };
    await mounted.render([networkVar('ORIGINAL_TOKEN')]);

    expect(mounted.container.querySelector('fieldset')?.hasAttribute('disabled')).toBe(true);
    expect(mounted.container.textContent).not.toContain('ORIGINAL_TOKEN');
    expect(saveButton()).toBeUndefined();
    expect(saveNetworkSecrets).not.toHaveBeenCalled();
  } finally {
    mockBrowserViewer = { status: 'loading' };
    mockUtsStatus = null;
    mounted.cleanup();
  }
});

it('keeps network secret drafts when a session refetch is unavailable', async () => {
  mockBrowserViewer = { status: 'authenticated', kiloUserId: 'first' };
  mockUtsStatus = { viewerAttempt: 'attempt-1', viewerSession: 'uts:first' };
  const saveNetworkSecrets = jest.fn(async () => ({ failures: [], saved: true }));
  const mounted = await mountProfileNetworkSecrets(networkSecretMutations(saveNetworkSecrets), [
    networkVar('ORIGINAL_TOKEN'),
  ]);
  const click = (label: string) =>
    act(async () => {
      const button = Array.from(mounted.container.querySelectorAll('button')).find(
        element => element.textContent === label
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      button.click();
    });
  const saveButton = () =>
    Array.from(mounted.container.querySelectorAll('button')).find(
      element => element.textContent === 'Save network secrets'
    );

  try {
    await click('Delete');
    expect(saveButton()).toBeTruthy();

    // A session check settling unavailable drops the viewer fields while status stays authenticated.
    mockBrowserViewer = { status: 'authenticated', kiloUserId: undefined };
    mockUtsStatus = { viewerAttempt: null, viewerSession: null };
    await mounted.render([networkVar('ORIGINAL_TOKEN')]);

    expect(mounted.container.querySelector('fieldset')?.hasAttribute('disabled')).not.toBe(true);
    expect(saveButton()).toBeTruthy();

    // The same viewer recovering keeps the draft.
    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'first' };
    mockUtsStatus = { viewerAttempt: 'attempt-2', viewerSession: 'uts:first' };
    await mounted.render([networkVar('ORIGINAL_TOKEN')]);

    expect(mounted.container.querySelector('fieldset')?.hasAttribute('disabled')).not.toBe(true);
    expect(saveButton()).toBeTruthy();

    // A different resolved viewer still retires the draft.
    mockBrowserViewer = { status: 'authenticated', kiloUserId: 'second' };
    mockUtsStatus = { viewerAttempt: 'attempt-3', viewerSession: 'uts:second' };
    await mounted.render([networkVar('ORIGINAL_TOKEN')]);

    expect(mounted.container.querySelector('fieldset')?.hasAttribute('disabled')).toBe(true);
    expect(mounted.container.textContent).not.toContain('ORIGINAL_TOKEN');
    expect(saveButton()).toBeUndefined();
    expect(saveNetworkSecrets).not.toHaveBeenCalled();
  } finally {
    mockBrowserViewer = { status: 'loading' };
    mockUtsStatus = null;
    mounted.cleanup();
  }
});
