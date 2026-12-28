import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import type { useEnvironmentSetupAgent as UseEnvironmentSetupAgent } from './useEnvironmentSetupAgent';

jest.mock('@kilocode/cloud-agent-profile', () => {
  const actual = jest.requireActual<typeof CloudAgentProfile>('@kilocode/cloud-agent-profile');
  return {
    ...actual,
    ENVIRONMENT_SETUP_LIMITS: {
      ...actual.ENVIRONMENT_SETUP_LIMITS,
      MAX_REQUIREMENTS_LENGTH: 16,
    },
  };
});

Object.assign(globalThis, { React });

type ModelPreferences = {
  lastSelected: { model: string; variant?: string } | null;
  isLoading: boolean;
  setLastSelected: jest.Mock;
};

const mockRouterPush = jest.fn();
const mockStart = jest.fn<
  (input: {
    repositories: unknown[];
    requirements: string;
    model: string;
    variant?: string;
  }) => Promise<{ kiloSessionId: string }>
>(async () => ({ kiloSessionId: 'ses_setup' }));
let mockModelPreferences: ModelPreferences = {
  lastSelected: null,
  isLoading: false,
  setLastSelected: jest.fn(),
};

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockRouterPush }),
}));

jest.mock('@/hooks/useEnvironmentSetupRuns', () => ({
  useEnvironmentSetupRunMutations: () => ({
    start: { isPending: false, mutateAsync: mockStart },
  }),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationDefaults: () => ({ data: undefined }),
}));

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: () => ({
    data: {
      data: [
        {
          id: 'model-1',
          name: 'Model One',
          isFree: false,
          mayTrainOnYourPrompts: false,
          hasUserByokAvailable: false,
          opencode: { variants: { low: {}, high: {} } },
        },
        {
          id: 'model-2',
          name: 'Model Two',
          isFree: false,
          mayTrainOnYourPrompts: false,
          hasUserByokAvailable: false,
          opencode: { variants: { low: {}, high: {} } },
        },
      ],
    },
    isLoading: false,
  }),
}));

jest.mock('@/lib/hooks/use-model-preferences', () => ({
  useModelPreferences: () => mockModelPreferences,
}));

jest.mock('@/lib/localStorage', () => ({
  safeLocalStorage: {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  },
}));

let useEnvironmentSetupAgent: typeof UseEnvironmentSetupAgent;
let ENVIRONMENT_SETUP_LIMITS: typeof CloudAgentProfile.ENVIRONMENT_SETUP_LIMITS;

beforeAll(async () => {
  ({ ENVIRONMENT_SETUP_LIMITS } = await import('@kilocode/cloud-agent-profile'));
  ({ useEnvironmentSetupAgent } = await import('./useEnvironmentSetupAgent'));
});

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
  };
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const replacements = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    previous.set(name, globals[name]);
    globals[name] = value;
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return { container, cleanup: () => previous.forEach((value, name) => (globals[name] = value)) };
}

describe('useEnvironmentSetupAgent variant selection', () => {
  const repositories = [{ fullName: 'kilo/repo', platform: 'github' as const }];
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let latest: ReturnType<typeof UseEnvironmentSetupAgent> | undefined;

  function Harness() {
    latest = useEnvironmentSetupAgent({
      organizationId: undefined,
      repositories,
    });
    return null;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockStart.mockResolvedValue({ kiloSessionId: 'ses_setup' });
    mockModelPreferences = {
      lastSelected: { model: 'model-1', variant: 'high' },
      isLoading: false,
      setLastSelected: jest.fn(),
    };
    latest = undefined;
    dom = installDom();
    root = createRoot(dom.container);
    act(() => root.render(createElement(Harness)));
  });

  afterEach(() => {
    act(() => root.unmount());
    dom.cleanup();
  });

  it('keeps the user-selected variant while the saved preference is stale', async () => {
    expect(latest?.modelChoice.variant).toBe('high');

    act(() => latest?.modelChoice.selectVariant('low'));

    expect(latest?.modelChoice.variant).toBe('low');
    expect(mockModelPreferences.setLastSelected).toHaveBeenCalledWith({
      model: 'model-1',
      variant: 'low',
    });

    await act(async () => {
      await latest?.startSetup();
    });

    expect(mockStart).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'model-1', variant: 'low' })
    );
  });

  it('keeps the selected variant after switching models while saved preferences lag', async () => {
    mockModelPreferences = {
      lastSelected: { model: 'model-2', variant: 'high' },
      isLoading: false,
      setLastSelected: jest.fn(),
    };
    act(() => root.render(createElement(Harness)));

    act(() => latest?.modelChoice.selectModel('model-1'));
    act(() => latest?.modelChoice.selectVariant('low'));
    act(() => latest?.modelChoice.selectModel('model-2'));

    expect(latest?.modelChoice.model).toBe('model-2');
    expect(latest?.modelChoice.variant).toBe('low');
    expect(mockModelPreferences.setLastSelected).toHaveBeenLastCalledWith({
      model: 'model-2',
      variant: 'low',
    });

    await act(async () => {
      await latest?.startSetup();
    });

    expect(mockStart).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'model-2', variant: 'low' })
    );
  });
});

describe('useEnvironmentSetupAgent guidance limit', () => {
  const repositories = [{ fullName: 'kilo/repo', platform: 'github' as const }];
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let latest: ReturnType<typeof UseEnvironmentSetupAgent> | undefined;

  function Harness() {
    latest = useEnvironmentSetupAgent({
      organizationId: undefined,
      repositories,
    });
    return null;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockStart.mockResolvedValue({ kiloSessionId: 'ses_setup' });
    mockModelPreferences = {
      lastSelected: { model: 'model-1' },
      isLoading: false,
      setLastSelected: jest.fn(),
    };
    latest = undefined;
    dom = installDom();
    root = createRoot(dom.container);
    act(() => root.render(createElement(Harness)));
  });

  afterEach(() => {
    act(() => root.unmount());
    dom.cleanup();
  });

  it('derives the guidance limit from the shared contract', async () => {
    const maxLength = ENVIRONMENT_SETUP_LIMITS.MAX_REQUIREMENTS_LENGTH;
    expect(maxLength).toBe(16);

    act(() => latest?.setGuidance('a'.repeat(maxLength)));
    expect(latest?.canStart).toBe(true);

    await act(async () => {
      await latest?.startSetup();
    });
    expect(mockStart).toHaveBeenCalledWith(
      expect.objectContaining({ requirements: 'a'.repeat(maxLength) })
    );

    mockStart.mockClear();
    act(() => latest?.setGuidance('a'.repeat(maxLength + 1)));
    expect(latest?.canStart).toBe(false);

    await act(async () => {
      await latest?.startSetup();
    });
    expect(mockStart).not.toHaveBeenCalled();
  });
});
