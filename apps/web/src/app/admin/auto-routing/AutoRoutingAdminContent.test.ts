import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from '@jest/globals';
import type { AutoRoutingClassifierAnalyticsResponse } from '@kilocode/auto-routing-contracts';
import type { AutoRoutingClassifierModelResponse } from '@kilocode/auto-routing-contracts';
import { AutoRoutingBreakdownTables, ClassifierTab, summaryRates } from './AutoRoutingAdminContent';

let mockHookHarnessActive = false;
let mockHookInitialized = false;
let mockHookState: string | null = null;
let mockSetStateCalls: Array<string | null> = [];
let mockEffectDeps: unknown[] | undefined;
let mockPendingEffect: (() => void) | undefined;
let mockMutationOptions:
  | { onSuccess?: (data: AutoRoutingClassifierModelResponse, model: string | null) => void }
  | undefined;

const mockMutationMutate = jest.fn();
const mockSetQueryData = jest.fn();
const mockToastSuccess = jest.fn();

jest.mock('react', () => {
  const actual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    ...actual,
    default: actual,
    useState: ((initial: unknown) => {
      if (!mockHookHarnessActive) return actual.useState(initial);
      const typedInitial = initial as string | null;
      if (!mockHookInitialized) {
        mockHookState = typedInitial;
        mockHookInitialized = true;
      }
      const setState = (next: string | null | ((prev: string | null) => string | null)) => {
        mockSetStateCalls.push(typeof next === 'function' ? next(mockHookState) : next);
        mockHookState = typeof next === 'function' ? next(mockHookState) : next;
      };
      return [mockHookState, setState];
    }) as typeof actual.useState,
    useEffect: ((effect: () => void, deps?: unknown[]) => {
      if (!mockHookHarnessActive) return actual.useEffect(effect, deps);
      const changed =
        mockEffectDeps === undefined ||
        deps === undefined ||
        deps.length !== mockEffectDeps.length ||
        deps.some((dep, index) => !Object.is(dep, mockEffectDeps?.[index]));
      if (changed) {
        mockEffectDeps = deps;
        mockPendingEffect = effect;
      }
    }) as typeof actual.useEffect,
  };
});

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    setQueryData: (...args: unknown[]) => mockSetQueryData(...args),
    cancelQueries: jest.fn(),
  }),
  useMutation: (options: {
    onSuccess?: (data: AutoRoutingClassifierModelResponse, model: string | null) => void;
  }) => {
    mockMutationOptions = options;
    return { mutate: (...args: unknown[]) => mockMutationMutate(...args), isPending: false };
  },
  useQuery: () => ({
    data: undefined,
    error: null,
    isLoading: false,
    isError: false,
    isSuccess: false,
  }),
}));

jest.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: jest.fn(),
  },
}));

const analytics: AutoRoutingClassifierAnalyticsResponse = {
  period: '24h',
  summary: {
    totalRequests: 10,
    classifiedRequests: 8,
    cachedRequests: 6,
    classifierErrors: 1,
    invalidRequests: 1,
    totalCostCredits: 0.0000123,
    avgDurationMs: 123.4,
    p95DurationMs: 456.7,
  },
  statusBreakdown: [{ status: 'classified', requests: 8 }],
  taskTypeBreakdown: [{ taskType: 'implementation', requests: 5, avgConfidence: 0.9 }],
  taskSubtypeBreakdown: [
    {
      taskType: 'implementation',
      subtaskType: 'feature_development',
      requests: 4,
      avgConfidence: 0.88,
    },
  ],
  classifierModelBreakdown: [{ classifierModel: 'google/gemini-2.5-flash-lite', requests: 10 }],
};

describe('summaryRates', () => {
  it('computes the cache hit rate against classified requests, not total requests', () => {
    expect(summaryRates(analytics.summary)).toEqual({
      classifiedRate: 0.8,
      cacheHitRate: 0.75,
    });
  });

  it('returns zero rates for an empty summary', () => {
    expect(summaryRates(undefined)).toEqual({
      classifiedRate: 0,
      cacheHitRate: 0,
    });
  });
});

function classifierResponse(
  overrides: Partial<AutoRoutingClassifierModelResponse> = {}
): AutoRoutingClassifierModelResponse {
  return {
    model: 'effective-model',
    override: null,
    benchmarkWinner: 'benchmark-winner',
    defaultModel: 'default-model',
    ...overrides,
  };
}

function classifierTabProps(data: AutoRoutingClassifierModelResponse) {
  return {
    classifierModelQuery: {
      data,
      error: null,
      isLoading: false,
      isSuccess: true,
      isFetching: false,
    },
    systemOneModelsQuery: {
      data: [],
      error: null,
      isLoading: false,
      isSuccess: true,
      isFetching: false,
    },
    analyticsQuery: {
      data: undefined,
      error: null,
      isLoading: false,
      isSuccess: false,
      isFetching: false,
      isError: false,
    },
    period: '24h',
    onPeriodChange: jest.fn(),
  } as unknown as React.ComponentProps<typeof ClassifierTab>;
}

function collectElements(
  node: React.ReactNode,
  result: React.ReactElement[] = []
): React.ReactElement[] {
  if (Array.isArray(node)) {
    node.forEach(child => collectElements(child, result));
    return result;
  }
  if (!React.isValidElement(node)) return result;
  result.push(node);
  const props = node.props as { children?: React.ReactNode };
  collectElements(props.children, result);
  return result;
}

function elementText(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(elementText).join('');
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!React.isValidElement(node)) return '';
  return elementText((node.props as { children?: React.ReactNode }).children);
}

function renderClassifierTab(props: React.ComponentProps<typeof ClassifierTab>) {
  mockHookHarnessActive = true;
  try {
    let element = ClassifierTab(props);
    for (let guard = 0; guard < 3 && mockPendingEffect; guard += 1) {
      const effect = mockPendingEffect;
      mockPendingEffect = undefined;
      effect();
      element = ClassifierTab(props);
    }
    return element;
  } finally {
    mockHookHarnessActive = false;
  }
}

type ComboboxElement = React.ReactElement<{
  value?: string;
  placeholder?: string;
  onValueChange: (value: string) => void;
}>;
type ButtonElement = React.ReactElement<{ disabled?: boolean; onClick: () => void }>;

function findCombobox(element: React.ReactElement): ComboboxElement | undefined {
  return collectElements(element).find(node => {
    const props = node.props as { label?: unknown; onValueChange?: unknown };
    return props.label === 'Set override' && typeof props.onValueChange === 'function';
  }) as ComboboxElement | undefined;
}

function findButton(element: React.ReactElement, label: string): ButtonElement | undefined {
  return collectElements(element).find(node => {
    const props = node.props as { type?: unknown };
    return props.type === 'button' && elementText(node).includes(label);
  }) as ButtonElement | undefined;
}

describe('ClassifierTab', () => {
  beforeEach(() => {
    mockHookHarnessActive = false;
    mockHookInitialized = false;
    mockHookState = null;
    mockSetStateCalls = [];
    mockEffectDeps = undefined;
    mockPendingEffect = undefined;
    mockMutationOptions = undefined;
    mockMutationMutate.mockClear();
    mockSetQueryData.mockClear();
    mockToastSuccess.mockClear();
  });

  it('defaults the combobox to empty and keeps save disabled when no override is set', () => {
    const tree = renderClassifierTab(classifierTabProps(classifierResponse()));
    const combobox = findCombobox(tree);

    expect(combobox?.props.value).toBe('');
    expect(combobox?.props.placeholder).toBe('default-model');
    expect(findButton(tree, 'Save override')?.props.disabled).toBe(true);
    expect(findButton(tree, 'Clear override')).toBeUndefined();
  });

  it('keeps save disabled for an existing override until a different model is selected', () => {
    const props = classifierTabProps(
      classifierResponse({ override: 'override-model', model: 'override-model' })
    );
    let tree = renderClassifierTab(props);

    expect(findCombobox(tree)?.props.value).toBe('override-model');
    expect(findButton(tree, 'Save override')?.props.disabled).toBe(true);

    findCombobox(tree)?.props.onValueChange('override-model');
    tree = renderClassifierTab(props);
    expect(findButton(tree, 'Save override')?.props.disabled).toBe(true);

    findCombobox(tree)?.props.onValueChange('replacement-model');
    tree = renderClassifierTab(props);
    expect(findCombobox(tree)?.props.value).toBe('replacement-model');
    expect(findButton(tree, 'Save override')?.props.disabled).toBe(false);
  });

  it('preserves an unsaved draft selection across background refetches', () => {
    const initial = classifierTabProps(classifierResponse());
    let tree = renderClassifierTab(initial);

    findCombobox(tree)?.props.onValueChange('draft-model');
    tree = renderClassifierTab(initial);
    tree = renderClassifierTab(
      classifierTabProps(
        classifierResponse({ override: 'server-override', model: 'server-override' })
      )
    );

    expect(findCombobox(tree)?.props.value).toBe('draft-model');
    expect(findButton(tree, 'Save override')?.props.disabled).toBe(false);
  });

  it('resets the draft to the saved server state after saving an override', () => {
    const initial = classifierTabProps(classifierResponse());
    let tree = renderClassifierTab(initial);

    findCombobox(tree)?.props.onValueChange('draft-model');
    renderClassifierTab(initial);
    mockSetStateCalls = [];
    mockMutationOptions?.onSuccess?.(
      classifierResponse({ override: 'draft-model', model: 'draft-model' }),
      'draft-model'
    );

    expect(mockSetStateCalls).toEqual([null]);
    tree = renderClassifierTab(
      classifierTabProps(classifierResponse({ override: 'draft-model', model: 'draft-model' }))
    );
    expect(findCombobox(tree)?.props.value).toBe('draft-model');
    expect(findButton(tree, 'Save override')?.props.disabled).toBe(true);
  });

  it('clears the override and resets the draft after clearing succeeds', () => {
    const props = classifierTabProps(
      classifierResponse({ override: 'override-model', model: 'override-model' })
    );
    let tree = renderClassifierTab(props);

    findCombobox(tree)?.props.onValueChange('draft-model');
    tree = renderClassifierTab(props);
    findButton(tree, 'Clear override')?.props.onClick();
    expect(mockMutationMutate).toHaveBeenCalledWith(null);

    mockSetStateCalls = [];
    mockMutationOptions?.onSuccess?.(classifierResponse(), null);
    expect(mockSetStateCalls).toEqual([null]);

    tree = renderClassifierTab(classifierTabProps(classifierResponse()));
    expect(findCombobox(tree)?.props.value).toBe('');
    expect(findButton(tree, 'Save override')?.props.disabled).toBe(true);
    expect(findButton(tree, 'Clear override')).toBeUndefined();
  });
});
describe('AutoRoutingBreakdownTables', () => {
  it('renders task type tables in a separate row after status and model tables', () => {
    const html = renderToStaticMarkup(
      React.createElement(AutoRoutingBreakdownTables, {
        analytics,
        loading: false,
      })
    );

    const statusIndex = html.indexOf('Status');
    const modelIndex = html.indexOf('Classifier Models');
    const taskTypeIndex = html.indexOf('Task Types');
    const taskSubtypeIndex = html.indexOf('Task Subtypes');

    expect(statusIndex).toBeGreaterThan(-1);
    expect(modelIndex).toBeGreaterThan(statusIndex);
    expect(taskTypeIndex).toBeGreaterThan(modelIndex);
    expect(taskSubtypeIndex).toBeGreaterThan(taskTypeIndex);
  });
});
