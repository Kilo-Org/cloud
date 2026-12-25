import React, { act, createElement, type ComponentProps } from 'react';
import { createRequire } from 'node:module';
import type { Root } from 'react-dom/client';
import type { ProfileVar } from '@/hooks/useCloudAgentProfiles';
import type { ProfileNetworkSecrets as ProfileNetworkSecretsComponent } from './ProfileNetworkSecrets';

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

function clickButton(container: HTMLElement, label: string): Promise<void> {
  return act(async () => {
    const button = Array.from(container.querySelectorAll('button')).find(
      element => element.textContent === label
    );
    if (!button) throw new Error(`Missing button: ${label}`);
    button.click();
  });
}

function changeInput(container: HTMLElement, index: number, value: string): Promise<void> {
  return act(async () => {
    const input = container.querySelectorAll<HTMLInputElement>('input')[index];
    if (!input) throw new Error(`Missing input at index ${index}`);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Input value setter missing');
    if (input.getAttribute('type') === null) input.setAttribute('type', 'text');
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

it('only deletes the selected network secret when the profile refetches during an edit', async () => {
  const setVars = jest.fn(async () => ({ success: true }));
  const mounted = await mountProfileNetworkSecrets(
    {
      setVars: { mutateAsync: setVars },
    },
    []
  );

  try {
    const original = networkVar('ORIGINAL_TOKEN');
    await mounted.render([original]);
    await clickButton(mounted.container, 'Delete');
    await mounted.render([original, networkVar('NEW_TOKEN')]);
    await clickButton(mounted.container, 'Save network secrets');

    expect(setVars).toHaveBeenCalledTimes(1);
    expect(setVars).toHaveBeenCalledWith({
      profileId: 'test-profile',
      organizationId: undefined,
      deleteKeys: ['ORIGINAL_TOKEN'],
      vars: [],
    });
  } finally {
    mounted.cleanup();
  }
});

it('saves multiple network secret deletes and upserts in one setVars mutation', async () => {
  const setVars = jest.fn(async () => ({ success: true }));
  const mounted = await mountProfileNetworkSecrets(
    {
      setVars: { mutateAsync: setVars },
    },
    []
  );

  try {
    await mounted.render([networkVar('FIRST_TOKEN'), networkVar('SECOND_TOKEN')]);
    await clickButton(mounted.container, 'Delete');
    await clickButton(mounted.container, 'Delete');
    await changeInput(mounted.container, 0, 'NEW_TOKEN');
    await changeInput(mounted.container, 1, 'synthetic-new');
    await changeInput(mounted.container, 2, 'new.example.com');
    await clickButton(mounted.container, 'Add network secret');
    await clickButton(mounted.container, 'Save network secrets');

    expect(setVars).toHaveBeenCalledTimes(1);
    expect(setVars).toHaveBeenCalledWith({
      profileId: 'test-profile',
      organizationId: undefined,
      deleteKeys: ['FIRST_TOKEN', 'SECOND_TOKEN'],
      vars: [
        {
          key: 'NEW_TOKEN',
          value: 'synthetic-new',
          isSecret: true,
          networkSecret: { allowedHosts: ['new.example.com'], locations: ['header'] },
        },
      ],
    });
  } finally {
    mounted.cleanup();
  }
});

it('keeps the user draft and retries the same batch after a failed save', async () => {
  const setVars = jest.fn(async () => {
    throw new Error('Profiles are limited to 50 variables');
  });
  const mounted = await mountProfileNetworkSecrets(
    {
      setVars: { mutateAsync: setVars },
    },
    []
  );

  try {
    await mounted.render([networkVar('ORIGINAL_TOKEN')]);
    await clickButton(mounted.container, 'Delete');
    await clickButton(mounted.container, 'Save network secrets');

    expect(setVars).toHaveBeenCalledTimes(1);
    expect(
      Array.from(mounted.container.querySelectorAll('button')).some(
        button => button.textContent === 'Save network secrets'
      )
    ).toBe(true);

    await clickButton(mounted.container, 'Save network secrets');
    expect(setVars).toHaveBeenCalledTimes(2);
    expect(setVars).toHaveBeenNthCalledWith(2, {
      profileId: 'test-profile',
      organizationId: undefined,
      deleteKeys: ['ORIGINAL_TOKEN'],
      vars: [],
    });
  } finally {
    mounted.cleanup();
  }
});

it('shows human-readable validation errors when submitting an empty network secret form', async () => {
  const mounted = await mountProfileNetworkSecrets(
    {
      setVars: { mutateAsync: jest.fn(async () => ({ success: true })) },
    },
    []
  );
  const alertText = () => mounted.container.querySelector('[role="alert"]')?.textContent ?? null;

  try {
    await clickButton(mounted.container, 'Add network secret');
    expect(alertText()).toBe('Variable name is required.');
    expect(alertText()).not.toContain('Too small');

    await changeInput(mounted.container, 0, 'NPM_TOKEN');
    await changeInput(mounted.container, 1, 'synthetic-secret');
    await clickButton(mounted.container, 'Add network secret');
    expect(alertText()).toBe('Enter at least one allowed domain.');
    expect(alertText()).not.toContain('Too small');
  } finally {
    mounted.cleanup();
  }
});
