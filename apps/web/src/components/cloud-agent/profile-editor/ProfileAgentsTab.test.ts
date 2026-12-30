/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Register Jest mocks before loading the component. */
import { jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as ProfileAgentsTabModule from './ProfileAgentsTab';
import type { ProfileAgent } from '@/hooks/useCloudAgentProfiles';

const mockMutations = {};
const mockUseProfileMutations = jest.fn(() => mockMutations);

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfileMutations: () => mockUseProfileMutations(),
}));

jest.mock('./useProfileModelOptions', () => ({
  useProfileModelOptions: () => ({ modelsData: {}, modelOptions: [] }),
}));

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/components/shared/ModelCombobox', () => ({ ModelCombobox: () => null }));
jest.mock('@/components/shared/VariantCombobox', () => ({ VariantCombobox: () => null }));

const { ProfileAgentsTab } = require('./ProfileAgentsTab') as typeof ProfileAgentsTabModule;

Object.assign(globalThis, { React });

function agent(id: string, name: string, slug: string): ProfileAgent {
  return {
    id,
    profileId: 'profile-1',
    slug,
    name,
    config: { mode: 'primary' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as ProfileAgent;
}

function renderTab(agents: ProfileAgent[]): string {
  return renderToStaticMarkup(
    createElement(ProfileAgentsTab, {
      profileId: 'profile-1',
      organizationId: undefined,
      agents,
      readOnly: true,
    })
  );
}

describe('ProfileAgentsTab slug chip', () => {
  it('allocates the mutation bundle once per tab regardless of agent count', () => {
    mockUseProfileMutations.mockClear();
    renderTab([
      agent('a', 'One', 'one'),
      agent('b', 'Two', 'two'),
      agent('c', 'Three', 'three'),
      agent('d', 'Four', 'four'),
    ]);
    expect(mockUseProfileMutations).toHaveBeenCalledTimes(1);
  });

  it('leaves out the slug of an agent whose name it only repeats', () => {
    mockUseProfileMutations.mockClear();
    const html = renderTab([
      agent('a', 'Reviewer', 'reviewer'),
      agent('b', 'Code Reviewer', 'code-reviewer'),
      agent('c', 'Reviewer', 'reviewer-pro'),
    ]);

    expect(html).not.toContain('>reviewer<');
    expect(html).not.toContain('>code-reviewer<');
    expect(html).toContain('>reviewer-pro<');
  });
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('ProfileAgentsTab create/edit form exclusivity', () => {
  let root: Root | undefined;
  let container: HTMLElement | undefined;
  let cleanup: (() => void) | undefined;

  beforeEach(async () => {
    const requireFromNext = createRequire(require.resolve('next/package.json'));
    const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      requestAnimationFrame: (callback: FrameRequestCallback) =>
        setTimeout(() => callback(Date.now()), 0),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const globals = globalThis as typeof globalThis & Record<string, unknown>;
    const previous = new Map(
      Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globals, key)])
    );
    Object.assign(globals, replacements);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else Reflect.deleteProperty(globals, key);
      }
    };

    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element as HTMLElement;
    const { createRoot } = await import('react-dom/client');
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function renderEditableTab(): Promise<HTMLElement> {
    await act(async () => {
      root?.render(
        createElement(ProfileAgentsTab, {
          profileId: 'profile-1',
          organizationId: undefined,
          agents: [agent('a', 'One', 'one')],
        })
      );
    });
    if (!container) throw new Error('Test root missing');
    return container;
  }

  function press(element: HTMLElement): void {
    element.dispatchEvent(new Event('click', { bubbles: true }));
  }

  function buttonsWithText(element: HTMLElement, text: string): HTMLButtonElement[] {
    return Array.from(element.querySelectorAll('button')).filter(
      candidate => candidate.textContent?.trim() === text
    );
  }

  function slugInputs(element: HTMLElement): HTMLInputElement[] {
    return Array.from(element.querySelectorAll('input')).filter(
      input => input.getAttribute('placeholder') === 'my-agent'
    );
  }

  it('mounts only the edit form when editing is opened from the create form', async () => {
    const element = await renderEditableTab();
    await act(async () => {
      press(buttonsWithText(element, 'Add agent')[0]!);
    });
    expect(slugInputs(element)).toHaveLength(1);

    await act(async () => {
      element
        .querySelector<HTMLButtonElement>('button[aria-label="Edit agent"]')!
        .dispatchEvent(new Event('click', { bubbles: true }));
    });

    const inputs = slugInputs(element);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.value).toBe('one');
    expect(buttonsWithText(element, 'Add agent')).toHaveLength(0);
  });

  it('hides the Add agent button while an agent is being edited', async () => {
    const element = await renderEditableTab();
    await act(async () => {
      element
        .querySelector<HTMLButtonElement>('button[aria-label="Edit agent"]')!
        .dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(slugInputs(element)).toHaveLength(1);
    expect(buttonsWithText(element, 'Add agent')).toHaveLength(0);
  });
});
