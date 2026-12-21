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

it('only deletes the selected network secret when the profile refetches during an edit', async () => {
  const deleteVar = jest.fn(async () => ({ success: true }));
  const mounted = await mountProfileNetworkSecrets(
    {
      deleteVar: { mutateAsync: deleteVar },
      setVar: { mutateAsync: jest.fn(async () => ({ success: true })) },
    },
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

  try {
    const original = networkVar('ORIGINAL_TOKEN');
    await mounted.render([original]);
    await click('Delete');
    await mounted.render([original, networkVar('NEW_TOKEN')]);
    await click('Save network secrets');

    expect(deleteVar.mock.calls).toEqual([
      [{ profileId: 'test-profile', organizationId: undefined, key: 'ORIGINAL_TOKEN' }],
    ]);
  } finally {
    mounted.cleanup();
  }
});

it('shows human-readable validation errors when submitting an empty network secret form', async () => {
  const mounted = await mountProfileNetworkSecrets(
    {
      deleteVar: { mutateAsync: jest.fn(async () => ({ success: true })) },
      setVar: { mutateAsync: jest.fn(async () => ({ success: true })) },
    },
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
