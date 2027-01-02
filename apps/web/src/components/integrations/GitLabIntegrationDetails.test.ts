import React, { act } from 'react';
import { createRequire } from 'node:module';
import { createRoot } from 'react-dom/client';
import type * as GitLabIntegrationDetailsModule from './GitLabIntegrationDetails';

globalThis.React = React;

type MutationOptions = {
  onSuccess?: (result: unknown, variables: Record<string, unknown>) => void;
  onError?: (error: Error, variables: Record<string, unknown>) => void;
};

type MutationHarness = {
  mutate: jest.Mock;
  isPending: boolean;
};

const mockMutations = new Map<string, MutationHarness>();
let latestOptions: Record<string, MutationOptions> = {};

const mockTrpc = {
  gitlab: {
    getInstallation: {
      queryOptions: () => ({}),
      queryKey: () => [],
    },
    validateInstance: {
      mutationOptions: (options: MutationOptions) => ({
        ...options,
        __key: 'validateInstance',
      }),
    },
    validatePAT: {
      mutationOptions: (options: MutationOptions) => ({ ...options, __key: 'validatePAT' }),
    },
    connectWithPAT: {
      mutationOptions: (options: MutationOptions) => ({ ...options, __key: 'connectWithPAT' }),
    },
    disconnect: {
      mutationOptions: (options: MutationOptions) => ({ ...options, __key: 'disconnect' }),
    },
    refreshRepositories: {
      mutationOptions: (options: MutationOptions) => ({
        ...options,
        __key: 'refreshRepositories',
      }),
    },
  },
};

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: { installed: false, installation: null }, isLoading: false }),
  useMutation: (options: MutationOptions & { __key: string }) => {
    latestOptions[options.__key] = options;
    let harness = mockMutations.get(options.__key);
    if (!harness) {
      harness = { mutate: jest.fn(), isPending: false };
      mockMutations.set(options.__key, harness);
    }
    return harness;
  },
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => jest.fn() }));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/components/ui/button', () => ({
  Button: (props: React.ComponentProps<'button'>) =>
    React.createElement(
      'button',
      { onClick: props.onClick, disabled: props.disabled },
      props.children
    ),
}));
jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: React.ComponentProps<'input'>) =>
    React.createElement('input', { ...props, onInput: onChange }),
}));

let GitLabIntegrationDetails: typeof GitLabIntegrationDetailsModule.GitLabIntegrationDetails;

beforeAll(() => {
  const actual = jest.requireActual<typeof GitLabIntegrationDetailsModule>(
    './GitLabIntegrationDetails'
  );
  GitLabIntegrationDetails = actual.GitLabIntegrationDetails;
});

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: Record<string, unknown> & {
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
    };
    document: Document;
  };
};

function installInteractiveDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  window.location = { origin: 'https://app.example.com' };
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    window,
    container,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

type Dom = ReturnType<typeof installInteractiveDom>;

const activeCleanups: Array<() => void> = [];

function renderGitLab() {
  const dom = installInteractiveDom();
  const root = createRoot(dom.container);
  act(() => {
    root.render(React.createElement(GitLabIntegrationDetails, { canManage: true }));
  });
  const cleanup = () => {
    act(() => {
      root.unmount();
    });
    dom.cleanup();
  };
  activeCleanups.push(cleanup);
  return { ...dom, root };
}

function findButton(dom: Dom, text: string) {
  const button = [...dom.container.querySelectorAll('button')].find(candidate =>
    candidate.textContent?.includes(text)
  );
  if (!button) throw new Error(`Button containing "${text}" not found`);
  return button;
}

function findInput(dom: Dom, id: string) {
  const input = dom.container.querySelector<HTMLInputElement>(`#${id}`);
  if (!input) throw new Error(`Input "${id}" not found`);
  return input;
}

function click(element: HTMLElement) {
  act(() => {
    element.click();
  });
}

function setInputValue(dom: Dom, input: HTMLInputElement, value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
    if (!setter) throw new Error('Input value setter missing');
    setter.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
}

function advanceTimers(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

function validatePATMock() {
  const harness = mockMutations.get('validatePAT');
  if (!harness) throw new Error('validatePAT mutation not registered');
  return harness.mutate;
}

const DEFAULT_URL = 'https://gitlab.com';
const PAT = 'synthetic-pat-value-123456';
const SELF_HOSTED_URL = 'https://gitlab.example.com';

function openSelfHosted(dom: Dom) {
  click(findButton(dom, 'self-hosted GitLab?'));
}

beforeEach(() => {
  jest.useFakeTimers();
  mockMutations.clear();
  latestOptions = {};
});

afterEach(() => {
  while (activeCleanups.length > 0) {
    activeCleanups.pop()?.();
  }
  jest.useRealTimers();
});

describe('GitLabIntegrationDetails PAT validation', () => {
  test('clears the PAT and does not validate when the instance URL is edited', () => {
    const dom = renderGitLab();
    click(findButton(dom, 'Personal Access Token'));
    setInputValue(dom, findInput(dom, 'patToken'), PAT);
    openSelfHosted(dom);
    setInputValue(dom, findInput(dom, 'instanceUrl'), SELF_HOSTED_URL);

    expect(findInput(dom, 'patToken').value).toBe('');
    const connectButton = findButton(dom, 'Connect Self-Hosted GitLab with PAT');
    expect(connectButton.disabled).toBe(true);

    advanceTimers(1000);
    expect(validatePATMock()).not.toHaveBeenCalled();
  });

  test('clears the PAT when the instance URL is edited after switching to the OAuth tab', () => {
    const dom = renderGitLab();
    click(findButton(dom, 'Personal Access Token'));
    setInputValue(dom, findInput(dom, 'patToken'), PAT);
    click(findButton(dom, 'OAuth'));
    openSelfHosted(dom);
    setInputValue(dom, findInput(dom, 'instanceUrl'), SELF_HOSTED_URL);

    click(findButton(dom, 'Personal Access Token'));
    expect(findInput(dom, 'patToken').value).toBe('');
    expect(findButton(dom, 'Connect Self-Hosted GitLab with PAT').disabled).toBe(true);

    advanceTimers(1000);
    expect(validatePATMock()).not.toHaveBeenCalled();
  });

  test('clears the PAT and does not send it to the default host when hiding self-hosted mode', () => {
    const dom = renderGitLab();
    click(findButton(dom, 'Personal Access Token'));
    openSelfHosted(dom);
    setInputValue(dom, findInput(dom, 'instanceUrl'), SELF_HOSTED_URL);
    setInputValue(dom, findInput(dom, 'patToken'), PAT);
    click(findButton(dom, 'Hide'));

    expect(findInput(dom, 'patToken').value).toBe('');
    expect(findButton(dom, 'Connect GitLab with PAT').disabled).toBe(true);

    advanceTimers(1000);
    expect(validatePATMock()).not.toHaveBeenCalled();
  });

  test('does not validate a PAT against an unvalidated or invalid self-hosted URL', () => {
    const dom = renderGitLab();
    click(findButton(dom, 'Personal Access Token'));
    openSelfHosted(dom);
    setInputValue(dom, findInput(dom, 'instanceUrl'), SELF_HOSTED_URL);
    setInputValue(dom, findInput(dom, 'patToken'), PAT);

    advanceTimers(499);
    expect(validatePATMock()).not.toHaveBeenCalled();

    advanceTimers(1);
    expect(validatePATMock()).not.toHaveBeenCalled();

    act(() => {
      latestOptions.validateInstance?.onError?.(new Error('unreachable host'), {});
    });

    advanceTimers(1000);
    expect(validatePATMock()).not.toHaveBeenCalled();
  });

  test('ignores an in-flight PAT validation response after the instance URL changes', () => {
    const dom = renderGitLab();
    click(findButton(dom, 'Personal Access Token'));
    setInputValue(dom, findInput(dom, 'patToken'), PAT);
    advanceTimers(500);

    expect(validatePATMock()).toHaveBeenCalledTimes(1);
    const variables = validatePATMock().mock.calls[0]?.[0] as Record<string, unknown>;

    openSelfHosted(dom);
    setInputValue(dom, findInput(dom, 'instanceUrl'), SELF_HOSTED_URL);

    act(() => {
      latestOptions.validatePAT?.onSuccess?.(
        {
          valid: true,
          user: { id: 1, username: 'synthetic-user', name: 'Synthetic User' },
          tokenInfo: {
            id: 1,
            name: 'synthetic-token',
            scopes: ['api'],
            expiresAt: null,
            active: true,
            lastUsedAt: null,
          },
        },
        variables
      );
    });

    expect(dom.container.textContent).not.toContain('Token valid for');
    expect(findButton(dom, 'Connect Self-Hosted GitLab with PAT').disabled).toBe(true);
  });

  test('validates a PAT on the default host after the debounce delay', () => {
    const dom = renderGitLab();
    click(findButton(dom, 'Personal Access Token'));
    setInputValue(dom, findInput(dom, 'patToken'), PAT);

    advanceTimers(499);
    expect(validatePATMock()).not.toHaveBeenCalled();

    advanceTimers(1);
    expect(validatePATMock()).toHaveBeenCalledTimes(1);
    expect(validatePATMock()).toHaveBeenCalledWith({ token: PAT, instanceUrl: DEFAULT_URL });
  });

  test('ignores a valid instance response for a previously entered URL', () => {
    const dom = renderGitLab();
    click(findButton(dom, 'Personal Access Token'));
    openSelfHosted(dom);
    setInputValue(dom, findInput(dom, 'instanceUrl'), SELF_HOSTED_URL);
    advanceTimers(500);

    const validateInstanceMock = mockMutations.get('validateInstance')?.mutate;
    if (!validateInstanceMock) throw new Error('validateInstance mutation not registered');
    expect(validateInstanceMock).toHaveBeenCalledWith({ instanceUrl: SELF_HOSTED_URL });

    setInputValue(dom, findInput(dom, 'instanceUrl'), 'https://other.gitlab.example.com');
    act(() => {
      latestOptions.validateInstance?.onSuccess?.(
        { valid: true, version: '17.0' },
        { instanceUrl: SELF_HOSTED_URL }
      );
    });

    expect(dom.container.textContent).not.toContain('GitLab 17.0 detected');

    setInputValue(dom, findInput(dom, 'patToken'), PAT);
    advanceTimers(1000);
    expect(validatePATMock()).not.toHaveBeenCalled();
  });

  test('ignores stale invalid and error instance responses for a previously entered URL', () => {
    const dom = renderGitLab();
    click(findButton(dom, 'Personal Access Token'));
    openSelfHosted(dom);
    setInputValue(dom, findInput(dom, 'instanceUrl'), SELF_HOSTED_URL);
    advanceTimers(500);

    setInputValue(dom, findInput(dom, 'instanceUrl'), 'https://other.gitlab.example.com');

    act(() => {
      latestOptions.validateInstance?.onSuccess?.(
        { valid: false, error: 'stale validation failure' },
        { instanceUrl: SELF_HOSTED_URL }
      );
    });
    expect(dom.container.textContent).not.toContain('stale validation failure');

    act(() => {
      latestOptions.validateInstance?.onError?.(new Error('stale network failure'), {
        instanceUrl: SELF_HOSTED_URL,
      });
    });
    expect(dom.container.textContent).not.toContain('stale network failure');
  });

  test('ignores in-flight instance responses after the URL becomes malformed', () => {
    const dom = renderGitLab();
    click(findButton(dom, 'Personal Access Token'));
    openSelfHosted(dom);
    setInputValue(dom, findInput(dom, 'instanceUrl'), SELF_HOSTED_URL);
    advanceTimers(500);

    setInputValue(dom, findInput(dom, 'instanceUrl'), 'not-a-url');
    expect(dom.container.textContent).toContain('Invalid URL format');

    act(() => {
      latestOptions.validateInstance?.onSuccess?.(
        { valid: true, version: '17.0' },
        { instanceUrl: SELF_HOSTED_URL }
      );
    });
    expect(dom.container.textContent).not.toContain('GitLab 17.0 detected');
    expect(dom.container.textContent).toContain('Invalid URL format');

    act(() => {
      latestOptions.validateInstance?.onError?.(new Error('stale network failure'), {
        instanceUrl: SELF_HOSTED_URL,
      });
    });
    expect(dom.container.textContent).not.toContain('stale network failure');
    expect(dom.container.textContent).toContain('Invalid URL format');
  });

  test('validates a PAT on a self-hosted host once the instance is valid', () => {
    const dom = renderGitLab();
    click(findButton(dom, 'Personal Access Token'));
    openSelfHosted(dom);
    setInputValue(dom, findInput(dom, 'instanceUrl'), SELF_HOSTED_URL);

    mockMutations
      .get('validateInstance')
      ?.mutate.mockImplementation((variables: { instanceUrl: string }) => {
        latestOptions.validateInstance?.onSuccess?.({ valid: true, version: '17.0' }, variables);
      });
    advanceTimers(500);
    expect(dom.container.textContent).toContain('GitLab 17.0 detected');

    setInputValue(dom, findInput(dom, 'patToken'), PAT);
    advanceTimers(500);
    expect(validatePATMock()).toHaveBeenCalledTimes(1);
    expect(validatePATMock()).toHaveBeenCalledWith({
      token: PAT,
      instanceUrl: SELF_HOSTED_URL,
    });
  });
});
