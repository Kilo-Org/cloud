import React, { act, createElement } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRoot, type Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type { SpendAlertsPanel as SpendAlertsPanelComponent } from './SpendAlertsPanel';
import type { SpendAlertsQueryData } from './spendAlertsPanelState';
import { SPEND_ALERTS_SAVED } from './spendAlertsPanelState';

// Jest compiles TSX with the classic runtime, so component modules loaded after
// this point need a global React binding even though Next.js compiles them with
// the automatic runtime.
globalThis.React = React;

const mockToastSuccess = jest.fn();
jest.mock('sonner', () => ({ toast: { success: mockToastSuccess } }));

const mockRefetch = jest.fn(async () => ({}));
let mockQueryData: SpendAlertsQueryData;
const mockSetQueryData = jest.fn((key: unknown, data: SpendAlertsQueryData) => {
  mockQueryData = data;
  return data;
});
let mockLastQueryOptions: { queryKey: unknown } | undefined;
let mockMutationOptions:
  | { onSuccess?: (saved: SpendAlertsQueryData, variables: unknown) => void }
  | undefined;
type PendingMutation = {
  variables: unknown;
  callbacks?: { onSuccess?: (saved: SpendAlertsQueryData) => void };
};
let mockPendingMutation: PendingMutation | undefined;
const mockMutate = jest.fn((variables: unknown, callbacks?: PendingMutation['callbacks']) => {
  mockPendingMutation = { variables, callbacks };
});
const mockResetMutation = jest.fn();
const mockQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['spendAlerts', 'get', input],
}));
const mockGetQueryKey = jest.fn((input: unknown) => ['spendAlerts', 'get', input]);
const mockMutationOptionsFactory = jest.fn((options: typeof mockMutationOptions) => options);
const mockSkipToken = Symbol('skipToken');

jest.mock('@tanstack/react-query', () => ({
  skipToken: mockSkipToken,
  useQuery: (options: { queryKey: unknown }) => {
    mockLastQueryOptions = options;
    return {
      data: mockQueryData,
      isLoading: false,
      isError: false,
      refetch: mockRefetch,
    };
  },
  useMutation: (options: typeof mockMutationOptions) => {
    mockMutationOptions = options;
    return {
      mutate: mockMutate,
      reset: mockResetMutation,
      isPending: false,
      isError: false,
    };
  },
  useQueryClient: () => ({ setQueryData: mockSetQueryData }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    spendAlerts: {
      get: { queryOptions: mockQueryOptions, queryKey: mockGetQueryKey },
      save: { mutationOptions: mockMutationOptionsFactory },
    },
  }),
}));

jest.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}));
jest.mock('lucide-react', () => ({
  AlertCircle: () => null,
  ExternalLink: () => null,
}));

jest.mock('@/components/ui/card', () => {
  const block = (tag: string) =>
    function Block({ children, ...props }: any) {
      return createElement(tag, { className: props.className }, children);
    };
  return {
    Card: block('div'),
    CardContent: block('div'),
    CardDescription: block('p'),
    CardHeader: block('div'),
    CardTitle: block('h2'),
  };
});
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, disabled }: any) =>
    createElement('button', { type: 'button', onClick, disabled }, children),
}));
jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, value, ...props }: any) =>
    createElement('input', {
      ...props,
      value,
      onChange: (event: { target: { value: string } }) => onChange(event),
    }),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, htmlFor }: any) => createElement('label', { htmlFor }, children),
}));
jest.mock('@/components/ui/switch', () => ({
  Switch: ({ id, checked, onCheckedChange, disabled }: any) =>
    createElement('button', {
      type: 'button',
      id,
      'data-switch-id': id,
      'data-checked': String(checked),
      disabled,
      onClick: () => {
        if (!disabled) onCheckedChange(!checked);
      },
    }),
}));
jest.mock('@/components/ui/select', () => {
  const block = (tag: string) =>
    function Block({ children }: any) {
      return createElement(tag, null, children);
    };
  return {
    Select: ({ children }: any) => createElement('div', null, children),
    SelectContent: block('div'),
    SelectItem: ({ children }: any) => createElement('div', null, children),
    SelectTrigger: block('button'),
    SelectValue: block('span'),
  };
});

function installDom(): { container: HTMLElement; cleanup: () => void } {
  return installLinkedom();
}

function queryData(overrides: Partial<SpendAlertsQueryData> = {}): SpendAlertsQueryData {
  return {
    scope: 'personal',
    scopeName: 'Ada Lovelace',
    canManage: true,
    pushCategoryEnabled: true,
    pushChannelBlocked: false,
    enabled: true,
    rules: [
      {
        kind: 'threshold',
        enabled: true,
        threshold: 50,
        windowHours: 24,
        multiplierBasisPoints: null,
        emailEnabled: true,
        pushEnabled: false,
        firing: false,
      },
      {
        kind: 'anomaly',
        enabled: true,
        threshold: null,
        windowHours: null,
        multiplierBasisPoints: 300,
        emailEnabled: true,
        pushEnabled: false,
        firing: false,
      },
    ],
    spend: {
      spend24hMicrodollars: 0,
      spend7dMicrodollars: 0,
      baselineHourlyMicrodollars: null,
    },
    ...overrides,
  };
}

let SpendAlertsPanel!: typeof SpendAlertsPanelComponent;
let mounted:
  | {
      container: HTMLElement;
      root: Root;
      props: Parameters<typeof SpendAlertsPanelComponent>[0];
      cleanup: () => void;
    }
  | undefined;

function mount(props: Parameters<typeof SpendAlertsPanelComponent>[0]) {
  const dom = installDom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(createElement(SpendAlertsPanel, props));
  });
  mounted = { ...dom, root, props };
}

function rerender(props: Parameters<typeof SpendAlertsPanelComponent>[0]) {
  act(() => {
    mounted!.props = props;
    mounted!.root.render(createElement(SpendAlertsPanel, props));
  });
}

function thresholdData(threshold: number, overrides: Partial<SpendAlertsQueryData> = {}) {
  return queryData({
    ...overrides,
    rules: [
      {
        kind: 'threshold',
        enabled: true,
        threshold,
        windowHours: 24,
        multiplierBasisPoints: null,
        emailEnabled: true,
        pushEnabled: false,
        firing: false,
      },
      {
        kind: 'anomaly',
        enabled: true,
        threshold: null,
        windowHours: null,
        multiplierBasisPoints: 300,
        emailEnabled: true,
        pushEnabled: false,
        firing: false,
      },
    ],
  });
}

function reactProps(element: Element): Record<string, any> {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  return (element as any)[key];
}

function button(text: string): HTMLButtonElement | undefined {
  return Array.from(mounted!.container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === text
  );
}

function resolveSave(
  saved: SpendAlertsQueryData,
  pending: PendingMutation | undefined = mockPendingMutation
) {
  if (!pending) throw new Error('no mutation in flight');
  act(() => {
    mockMutationOptions?.onSuccess?.(saved, pending.variables);
    pending.callbacks?.onSuccess?.(saved);
    // A real query client notifies observers when setQueryData updates the
    // cache, re-rendering the panel with the saved payload.
    mounted!.root.render(createElement(SpendAlertsPanel, mounted!.props));
  });
}

beforeAll(async () => {
  ({ SpendAlertsPanel } = await import('./SpendAlertsPanel'));
});

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  jest.clearAllMocks();
  mockQueryData = queryData();
  mockLastQueryOptions = undefined;
  mockMutationOptions = undefined;
  mockPendingMutation = undefined;
});

afterEach(async () => {
  if (mounted) {
    await act(async () => {
      mounted!.root.unmount();
    });
    mounted.cleanup();
    mounted = undefined;
  }
});

describe('SpendAlertsPanel save cache update', () => {
  it('replaces the active personal query cache from the save response without refetching', () => {
    mount({});
    expect(mockLastQueryOptions?.queryKey).toEqual(['spendAlerts', 'get', {}]);

    act(() => button('Save')?.click());
    expect(mockMutate).toHaveBeenCalledTimes(1);

    const saved = queryData({ pushCategoryEnabled: false, pushChannelBlocked: true });
    resolveSave(saved);

    expect(mockSetQueryData).toHaveBeenCalledTimes(1);
    expect(mockSetQueryData).toHaveBeenCalledWith(['spendAlerts', 'get', {}], saved);
    expect(mockRefetch).not.toHaveBeenCalled();
    expect(mockToastSuccess).toHaveBeenCalledTimes(1);
    expect(mockToastSuccess).toHaveBeenCalledWith(SPEND_ALERTS_SAVED);
  });

  it('uses the organization-scoped query key when saving an organization panel', () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    mount({ organizationId, callerRole: 'owner' });
    expect(mockLastQueryOptions?.queryKey).toEqual(['spendAlerts', 'get', { organizationId }]);

    act(() => button('Save')?.click());
    const saved = queryData({ scope: 'organization', scopeName: 'Acme' });
    resolveSave(saved);

    expect(mockSetQueryData).toHaveBeenCalledWith(
      ['spendAlerts', 'get', { organizationId }],
      saved
    );
    expect(mockRefetch).not.toHaveBeenCalled();
  });

  it('keeps in-flight draft edits while the cache and channel controls adopt saved values', () => {
    mount({});

    const limitInput = () =>
      mounted!.container.querySelector('input[type="number"]') as HTMLInputElement;
    act(() => {
      reactProps(limitInput()).onChange({ target: { value: '75' } });
    });
    act(() => button('Save')?.click());

    // Edit while the save request is still in flight.
    act(() => {
      reactProps(limitInput()).onChange({ target: { value: '125' } });
    });

    const saved = queryData({
      pushCategoryEnabled: false,
      pushChannelBlocked: true,
      rules: [
        {
          kind: 'threshold',
          enabled: true,
          threshold: 120,
          windowHours: 24,
          multiplierBasisPoints: null,
          emailEnabled: true,
          pushEnabled: false,
          firing: false,
        },
        {
          kind: 'anomaly',
          enabled: true,
          threshold: null,
          windowHours: null,
          multiplierBasisPoints: 300,
          emailEnabled: true,
          pushEnabled: false,
          firing: false,
        },
      ],
    });
    resolveSave(saved);

    expect(mockSetQueryData).toHaveBeenCalledWith(['spendAlerts', 'get', {}], saved);
    expect(mockRefetch).not.toHaveBeenCalled();
    expect(limitInput().value).toBe('125');
    expect(mounted!.container.textContent).toContain('Get the mobile app');
    const pushSwitch = mounted!.container.querySelector(
      '[data-switch-id$="-threshold-push"]'
    ) as HTMLButtonElement;
    expect(pushSwitch.disabled).toBe(true);
    expect(mockToastSuccess).toHaveBeenCalledTimes(1);
  });

  it('does not let a superseded save response overwrite newer cache data', () => {
    mount({});
    const limitInput = () =>
      mounted!.container.querySelector('input[type="number"]') as HTMLInputElement;

    act(() => {
      reactProps(limitInput()).onChange({ target: { value: '75' } });
    });
    act(() => button('Save')?.click());
    const firstSave = mockPendingMutation;
    if (!firstSave) throw new Error('no first mutation in flight');

    act(() => {
      reactProps(limitInput()).onChange({ target: { value: '125' } });
    });
    act(() => button('Save')?.click());
    const secondSave = mockPendingMutation;
    if (!secondSave || secondSave === firstSave) {
      throw new Error('second mutation was not started');
    }

    resolveSave(queryData({ pushCategoryEnabled: false }), firstSave);
    expect(mockSetQueryData).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();

    const latest = queryData({ pushChannelBlocked: true });
    resolveSave(latest, secondSave);
    expect(mockSetQueryData).toHaveBeenCalledTimes(1);
    expect(mockSetQueryData).toHaveBeenCalledWith(['spendAlerts', 'get', {}], latest);
    expect(mockToastSuccess).toHaveBeenCalledTimes(1);
  });

  it('adopts fresh query data into untouched fields on a refetch', () => {
    mount({});
    const limitInput = () =>
      mounted!.container.querySelector('input[type="number"]') as HTMLInputElement;
    expect(limitInput().value).toBe('50');

    mockQueryData = thresholdData(80);
    rerender({});

    expect(limitInput().value).toBe('80');
  });

  it('keeps a local edit across a refetch while status indicators update', () => {
    mount({});
    const limitInput = () =>
      mounted!.container.querySelector('input[type="number"]') as HTMLInputElement;
    act(() => {
      reactProps(limitInput()).onChange({ target: { value: '75' } });
    });

    mockQueryData = thresholdData(80, { pushChannelBlocked: true });
    rerender({});

    expect(limitInput().value).toBe('75');
    expect(mounted!.container.textContent).toContain('Get the mobile app');
  });

  it('drops the previous scope edit when organizationId changes and switching back', () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    mount({});
    const limitInput = () =>
      mounted!.container.querySelector('input[type="number"]') as HTMLInputElement;
    act(() => {
      reactProps(limitInput()).onChange({ target: { value: '75' } });
    });

    mockQueryData = thresholdData(80, {
      scope: 'organization',
      scopeName: 'Acme',
    });
    rerender({ organizationId, callerRole: 'owner' });
    expect(limitInput().value).toBe('80');

    mockQueryData = thresholdData(50);
    rerender({});
    expect(limitInput().value).toBe('50');
  });

  it('skips the query and renders no save controls for a non-billing caller', () => {
    mount({ organizationId: '00000000-0000-4000-8000-000000000001', callerRole: 'member' });

    expect(mockQueryOptions).toHaveBeenCalledWith(expect.any(Symbol));
    expect(mockQueryOptions.mock.calls[0]?.[0]).toBe(mockSkipToken);
    expect(mounted!.container.innerHTML).toBe('');
    expect(button('Save')).toBeUndefined();
  });
});
