import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import * as React from 'react';
import type { Root } from 'react-dom/client';
import type { CloudAgentSettingsData } from '@/hooks/useCloudAgentSettings';

type AutoGitInput = { autoCommit?: boolean; autoBranch?: boolean };

const mockMutate = jest.fn<(input: AutoGitInput) => void>();
let mockMutationState: { isPending: boolean; isError: boolean } = {
  isPending: false,
  isError: false,
};
let mockVariables: AutoGitInput | undefined;

jest.mock('@/hooks/useCloudAgentSettings', () => ({
  useSetAutoGitMutation: () => ({
    isPending: mockMutationState.isPending,
    isError: mockMutationState.isError,
    variables: mockVariables,
    mutate: mockMutate,
  }),
}));

jest.mock('@/components/ui/switch', () => ({
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) =>
    React.createElement('button', {
      ...props,
      type: 'button',
      role: 'switch',
      'aria-checked': checked ? 'true' : 'false',
      onClick: () => onCheckedChange?.(!checked),
    }),
}));

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const settings: CloudAgentSettingsData = {
  canManage: true,
  contextAllocation: null,
  builtinAgents: {},
  modelContextLimits: {},
  autoGit: { autoCommit: true, autoBranch: true },
  repositories: [],
  capabilities: null,
  capabilitiesByPlatform: { github: null, gitlab: null },
};

describe('AutoGitSection', () => {
  let root: Root;
  let container: HTMLElement;
  let restoreGlobals: () => void;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockMutationState = { isPending: false, isError: false };
    mockVariables = undefined;
    const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = Object.fromEntries(
      Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    restoreGlobals = () => void Object.assign(globalThis, previous);
    const { createRoot } = await import('react-dom/client');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    React.act(() => root.unmount());
    restoreGlobals();
  });

  async function render(data: CloudAgentSettingsData = settings) {
    const { AutoGitSection } = await import('./AutoGitSection');
    React.act(() => root.render(React.createElement(AutoGitSection, { settings: data })));
  }

  function switchFor(label: string): HTMLButtonElement {
    const field = Array.from(container.querySelectorAll('label')).find(
      element => element.textContent === label
    );
    const element = container.querySelector<HTMLButtonElement>(
      `[role="switch"][id="${field?.getAttribute('for')}"]`
    );
    if (!element) throw new Error(`Missing switch: ${label}`);
    return element;
  }

  it('renders one labelled switch for each automatic git behavior', async () => {
    await render();
    for (const label of ['Automatic commit and push', 'Automatic branch creation']) {
      expect(switchFor(label).getAttribute('aria-checked')).toBe('true');
    }
    expect(container.textContent).toContain(
      'Commit the agent’s changes after each message and push them to the session’s branch.'
    );
  });

  it('writes only the commit setting when the commit switch changes', async () => {
    await render();
    React.act(() => switchFor('Automatic commit and push').click());
    expect(mockMutate).toHaveBeenCalledWith({ autoCommit: false });
  });

  it('writes only the branch setting when the branch switch changes', async () => {
    await render();
    React.act(() => switchFor('Automatic branch creation').click());
    expect(mockMutate).toHaveBeenCalledWith({ autoBranch: false });
  });

  it('shows the switch state from settings', async () => {
    await render({
      ...settings,
      autoGit: { autoCommit: false, autoBranch: false },
    });
    for (const label of ['Automatic commit and push', 'Automatic branch creation']) {
      expect(switchFor(label).getAttribute('aria-checked')).toBe('false');
    }
  });

  it('reports a failed save', async () => {
    mockMutationState = { isPending: false, isError: true };
    mockVariables = { autoBranch: false };
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not save the Git settings. Try again.'
    );
  });

  it('retries with the settings of the failed save', async () => {
    mockMutationState = { isPending: false, isError: true };
    mockVariables = { autoBranch: false };
    await render();
    const retry = Array.from(container.querySelectorAll('button')).find(
      element => element.textContent === 'Retry'
    );
    if (!retry) throw new Error('Missing Retry button');
    React.act(() => retry.click());
    expect(mockMutate).toHaveBeenCalledWith({ autoBranch: false });
  });
});
