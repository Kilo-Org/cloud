import { beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as ModelOptionModule from '@/components/shared/model-option';
import { SecurityConfigForm } from './SecurityConfigForm';
import {
  buildSecurityConfigFormState,
  buildSecurityConfigSaveMutationInput,
  buildSecurityConfigSavePayload,
  normalizeSecurityConfigData,
  type SecurityConfigFormState,
} from './security-config-types';

jest.mock('next/navigation', () => ({
  useRouter: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));
const mockUseModelSelectorList = jest.fn();
const mockUseOrganizationModels = jest.fn();
const mockUseOrganizationDefaults = jest.fn();
const mockCatalogModelToOption = jest.fn();
const mockModelCombobox = jest.fn();

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (...args: unknown[]) => mockUseModelSelectorList(...args),
}));
jest.mock('@/components/cloud-agent/hooks/useOrganizationModels', () => ({
  useOrganizationModels: (...args: unknown[]) => mockUseOrganizationModels(...args),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationDefaults: (...args: unknown[]) => mockUseOrganizationDefaults(...args),
}));
jest.mock('@/components/shared/model-option', () => ({
  catalogModelToOption: (...args: unknown[]) => mockCatalogModelToOption(...args),
}));
jest.mock('./SecurityAgentContext', () => ({
  useSecurityAgent: () => ({ trackUiInteraction: jest.fn() }),
}));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: (props: { models: { id: string; name: string }[] }) => {
    mockModelCombobox(props);
    return React.createElement(
      'div',
      { 'data-models': props.models.map(model => `${model.id}:${model.name}`).join(',') },
      null
    );
  },
}));

const { catalogModelToOption } = jest.requireActual(
  '@/components/shared/model-option'
) as typeof ModelOptionModule;

const catalogModels = [
  { id: 'anthropic/claude-sonnet', name: 'Claude Sonnet' },
  { id: 'openai/gpt', name: 'GPT' },
];

beforeEach(() => {
  mockUseModelSelectorList.mockReset();
  mockUseOrganizationModels.mockReset();
  mockUseOrganizationDefaults.mockReset();
  mockCatalogModelToOption.mockReset();
  mockModelCombobox.mockReset();
  mockCatalogModelToOption.mockImplementation(catalogModelToOption);
  mockUseModelSelectorList.mockReturnValue({
    data: { data: catalogModels },
    isLoading: false,
  });
  mockUseOrganizationModels.mockReturnValue({ modelOptions: [], isLoadingModels: false });
  mockUseOrganizationDefaults.mockReturnValue({ data: undefined });
});

Object.assign(globalThis, { React });

const baseFormState: SecurityConfigFormState = {
  slaConfig: { critical: 15, high: 30, medium: 45, low: 90 },
  slaEnabled: true,
  repositorySelectionMode: 'selected',
  selectedRepositoryIds: [],
  triageModelSlug: 'triage-model',
  analysisModelSlug: 'analysis-model',
  analysisMode: 'auto',
  autoDismissEnabled: false,
  autoDismissConfidenceThreshold: 'high',
  autoAnalysisEnabled: false,
  autoAnalysisMinSeverity: 'high',
  autoAnalysisIncludeExisting: false,
  autoRemediationEnabled: true,
  autoRemediationMinSeverity: 'high',
  autoRemediationIncludeExisting: false,
  autoRemediationRequireApproval: false,
  remediationModelSlug: 'remediation-model',
  slaNotificationsEnabled: false,
  slaNotificationMinSeverity: 'high',
  slaNotificationWarningDays: 3,
  newFindingNotificationsEnabled: false,
  newFindingNotificationMinSeverity: 'high',
};

describe('SecurityConfigForm config round-trip', () => {
  it('includes autoRemediationRequireApproval in the save payload', () => {
    const payload = buildSecurityConfigSavePayload(baseFormState);

    expect(payload.autoRemediationRequireApproval).toBe(false);
  });

  it('preserves a hydrated autoRemediationRequireApproval=false value', () => {
    const formState = buildSecurityConfigFormState({ autoRemediationRequireApproval: false });

    expect(formState.autoRemediationRequireApproval).toBe(false);
    expect(buildSecurityConfigSavePayload(formState).autoRemediationRequireApproval).toBe(false);
  });

  it('defaults autoRemediationRequireApproval to false when the config omits it', () => {
    const formState = buildSecurityConfigFormState(undefined);

    expect(formState.autoRemediationRequireApproval).toBe(false);
  });
});

describe('normalizeSecurityConfigData', () => {
  it('preserves extra server fields and keeps model slugs optional', () => {
    const normalized = normalizeSecurityConfigData({
      hasConfig: true,
      isEnabled: true,
      autoRemediationEnabledAt: null,
      analysisModelSlug: 'analysis-model',
    });

    expect(normalized).toMatchObject({
      hasConfig: true,
      isEnabled: true,
      autoRemediationEnabledAt: null,
      analysisModelSlug: 'analysis-model',
      autoRemediationRequireApproval: false,
    });
    expect(normalized?.triageModelSlug).toBeUndefined();
    expect(normalized?.remediationModelSlug).toBeUndefined();
  });

  it('shares defaults with buildSecurityConfigFormState', () => {
    const normalized = normalizeSecurityConfigData({});
    const formState = buildSecurityConfigFormState(undefined);

    expect(normalized).toMatchObject({
      slaEnabled: formState.slaEnabled,
      repositorySelectionMode: formState.repositorySelectionMode,
      selectedRepositoryIds: formState.selectedRepositoryIds,
      analysisMode: formState.analysisMode,
      autoDismissEnabled: formState.autoDismissEnabled,
      autoDismissConfidenceThreshold: formState.autoDismissConfidenceThreshold,
      autoAnalysisEnabled: formState.autoAnalysisEnabled,
      autoAnalysisMinSeverity: formState.autoAnalysisMinSeverity,
      autoAnalysisIncludeExisting: formState.autoAnalysisIncludeExisting,
      autoRemediationEnabled: formState.autoRemediationEnabled,
      autoRemediationMinSeverity: formState.autoRemediationMinSeverity,
      autoRemediationIncludeExisting: formState.autoRemediationIncludeExisting,
      autoRemediationRequireApproval: formState.autoRemediationRequireApproval,
      slaNotificationsEnabled: formState.slaNotificationsEnabled,
      slaNotificationMinSeverity: formState.slaNotificationMinSeverity,
      slaNotificationWarningDays: formState.slaNotificationWarningDays,
      newFindingNotificationsEnabled: formState.newFindingNotificationsEnabled,
      newFindingNotificationMinSeverity: formState.newFindingNotificationMinSeverity,
    });
  });
});

describe('buildSecurityConfigSaveMutationInput', () => {
  it('maps SLA days and preserves every config field for the mutation payload', () => {
    const payload = buildSecurityConfigSavePayload({
      ...baseFormState,
      slaConfig: { critical: 1, high: 2, medium: 3, low: 4 },
      autoRemediationRequireApproval: false,
      slaNotificationWarningDays: 7,
    });

    const input = buildSecurityConfigSaveMutationInput(payload, 42);

    expect(input).toEqual({
      expectedRevision: 42,
      slaCriticalDays: 1,
      slaHighDays: 2,
      slaMediumDays: 3,
      slaLowDays: 4,
      slaEnabled: true,
      repositorySelectionMode: 'selected',
      selectedRepositoryIds: [],
      triageModelSlug: 'triage-model',
      analysisModelSlug: 'analysis-model',
      modelSlug: 'analysis-model',
      analysisMode: 'auto',
      autoDismissEnabled: false,
      autoDismissConfidenceThreshold: 'high',
      autoAnalysisEnabled: false,
      autoAnalysisMinSeverity: 'high',
      autoAnalysisIncludeExisting: false,
      autoRemediationEnabled: true,
      autoRemediationMinSeverity: 'high',
      autoRemediationIncludeExisting: false,
      autoRemediationRequireApproval: false,
      remediationModelSlug: 'remediation-model',
      slaNotificationsEnabled: false,
      slaNotificationMinSeverity: 'high',
      slaNotificationWarningDays: 7,
      newFindingNotificationsEnabled: false,
      newFindingNotificationMinSeverity: 'high',
    });
    expect(input).not.toHaveProperty('critical');
    expect(input).not.toHaveProperty('high');
    expect(input).not.toHaveProperty('medium');
    expect(input).not.toHaveProperty('low');
  });

  it('preserves a null expectedRevision for first saves', () => {
    const payload = buildSecurityConfigSavePayload(baseFormState);

    expect(buildSecurityConfigSaveMutationInput(payload, null).expectedRevision).toBeNull();
  });
});

it('shows the repository picker before Security Agent is enabled', () => {
  const html = renderToStaticMarkup(
    React.createElement(SecurityConfigForm, {
      initialConfig: buildSecurityConfigFormState({ repositorySelectionMode: 'selected' }),
      repositories: [
        { id: 1, fullName: 'o/r', name: 'r', private: true, dependabotAlerts: 'enabled' },
      ],
      viewState: { enabled: false, isSaving: false, isToggling: false },
      onSave: jest.fn(),
      onToggleEnabled: jest.fn(),
    })
  );

  expect(html).toContain('Repository selection');
  expect(html).toContain('Search repositories...');
  expect(html).not.toContain('AI models');
});

it('shows repository loading states instead of the empty state while repositories load', () => {
  const html = renderToStaticMarkup(
    React.createElement(SecurityConfigForm, {
      initialConfig: buildSecurityConfigFormState(undefined),
      repositories: [],
      viewState: {
        enabled: false,
        isLoadingRepositories: true,
        isSaving: false,
        isToggling: false,
      },
      onSave: jest.fn(),
      onToggleEnabled: jest.fn(),
    })
  );

  expect(html).toContain('Loading repositories...');
  expect(html).toContain('Loading repositories from GitHub...');
  expect(html).not.toContain('No repositories found');
  expect(html).not.toContain('No repositories are available');
});

it('resets to the shared default form state from the Reset defaults action', async () => {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: Window & typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing settings form test root');

  const globals = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    requestAnimationFrame: jest.fn(() => 1),
    cancelAnimationFrame: jest.fn(),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.fromEntries(
    Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)])
  );
  Object.assign(globalThis, globals);
  const root = createRoot(container);
  const onSave = jest.fn();

  try {
    await act(() =>
      root.render(
        React.createElement(SecurityConfigForm, {
          initialConfig: buildSecurityConfigFormState({
            slaCriticalDays: 5,
            autoRemediationRequireApproval: false,
            selectedRepositoryIds: [1],
          }),
          repositories: [
            { id: 1, fullName: 'o/r', name: 'r', private: true, dependabotAlerts: 'enabled' },
          ],
          viewState: { enabled: true, isSaving: false, isToggling: false },
          onSave,
          onToggleEnabled: jest.fn(),
        })
      )
    );

    const resetButton = [...container.querySelectorAll('button')].find(button =>
      button.textContent?.includes('Reset defaults')
    );
    if (!resetButton) throw new Error('Missing Reset defaults button');
    await act(() => {
      resetButton.dispatchEvent(new window.Event('click', { bubbles: true }));
    });

    const saveButton = [...container.querySelectorAll('button')].find(button =>
      button.textContent?.includes('Save changes')
    );
    if (!saveButton) throw new Error('Missing Save changes button');
    await act(() => {
      saveButton.dispatchEvent(new window.Event('click', { bubbles: true }));
    });

    expect(onSave).toHaveBeenCalledWith(
      buildSecurityConfigSavePayload(buildSecurityConfigFormState(undefined)),
      undefined
    );
  } finally {
    await act(() => root.unmount());
    Object.assign(globalThis, previous);
  }
});

it('shows a saved form after enable persists the only draft change', async () => {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: Window & typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing settings form test root');

  const globals = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    requestAnimationFrame: jest.fn(() => 1),
    cancelAnimationFrame: jest.fn(),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.fromEntries(
    Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)])
  );
  Object.assign(globalThis, globals);
  const root = createRoot(container);
  const initialConfig = buildSecurityConfigFormState({ repositorySelectionMode: 'selected' });
  const render = (enabled: boolean, config: SecurityConfigFormState) =>
    act(() =>
      root.render(
        React.createElement(SecurityConfigForm, {
          initialConfig: config,
          repositories: [
            { id: 1, fullName: 'o/r', name: 'r', private: true, dependabotAlerts: 'enabled' },
          ],
          viewState: { enabled, isSaving: false, isToggling: false },
          onSave: jest.fn(),
          onToggleEnabled: jest.fn(),
        })
      )
    );

  try {
    await render(false, initialConfig);
    const selectAll = [...container.querySelectorAll('button')].find(
      button => button.textContent === 'Select All'
    );
    if (!selectAll) throw new Error('Missing repository selection button');
    await act(() => {
      selectAll.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    expect(container.textContent).toContain('1 of 1 repositories selected');

    await render(true, {
      ...initialConfig,
      selectedRepositoryIds: [1],
      autoRemediationRequireApproval: false,
    });

    expect(container.textContent).toContain('All changes saved');
  } finally {
    await act(() => root.unmount());
    Object.assign(globalThis, previous);
  }
});

describe('SecurityConfigForm model catalog gating', () => {
  it.each([
    { organizationId: 'org-1', label: 'organization' },
    { organizationId: undefined, label: 'personal' },
  ])('does not fetch models while disabled for $label', ({ organizationId }) => {
    const html = renderToStaticMarkup(
      React.createElement(SecurityConfigForm, {
        organizationId,
        initialConfig: buildSecurityConfigFormState(undefined),
        repositories: [],
        viewState: { enabled: false, isSaving: false, isToggling: false },
        onSave: jest.fn(),
        onToggleEnabled: jest.fn(),
      })
    );

    expect(html).not.toContain('AI models');
    expect(mockUseModelSelectorList).toHaveBeenCalledWith(organizationId, false);
    expect(mockUseOrganizationDefaults).not.toHaveBeenCalled();
    expect(mockUseOrganizationModels).not.toHaveBeenCalled();
    expect(mockCatalogModelToOption).not.toHaveBeenCalled();
  });

  it('requests the member model list and maps catalog models while enabled', () => {
    const html = renderToStaticMarkup(
      React.createElement(SecurityConfigForm, {
        organizationId: 'org-1',
        initialConfig: buildSecurityConfigFormState(undefined),
        repositories: [],
        viewState: { enabled: true, isSaving: false, isToggling: false },
        onSave: jest.fn(),
        onToggleEnabled: jest.fn(),
      })
    );

    expect(mockUseModelSelectorList).toHaveBeenCalledWith('org-1', true);
    expect(mockUseOrganizationDefaults).not.toHaveBeenCalled();
    expect(mockUseOrganizationModels).not.toHaveBeenCalled();
    expect(mockCatalogModelToOption).toHaveBeenCalledTimes(catalogModels.length);
    expect(html).toContain('AI models');
    expect(html).toContain('anthropic/claude-sonnet:Claude Sonnet');
    expect(html).toContain('openai/gpt:GPT');
  });

  it('loads mapped models immediately when enabled toggles from false to true', async () => {
    const requireFromHere = createRequire(__filename);
    const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
    const { parseHTML } = requireFromNext('linkedom') as {
      parseHTML: (html: string) => { window: Window & typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing settings form test root');

    const globals = {
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      requestAnimationFrame: jest.fn(() => 1),
      cancelAnimationFrame: jest.fn(),
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = Object.fromEntries(
      Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    const root = createRoot(container);
    const initialConfig = buildSecurityConfigFormState(undefined);
    const render = (enabled: boolean) =>
      act(() =>
        root.render(
          React.createElement(SecurityConfigForm, {
            organizationId: 'org-1',
            initialConfig,
            repositories: [],
            viewState: { enabled, isSaving: false, isToggling: false },
            onSave: jest.fn(),
            onToggleEnabled: jest.fn(),
          })
        )
      );

    try {
      await render(false);

      expect(mockUseModelSelectorList).toHaveBeenLastCalledWith('org-1', false);
      expect(mockCatalogModelToOption).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('AI models');

      await render(true);

      expect(mockUseModelSelectorList).toHaveBeenLastCalledWith('org-1', true);
      expect(mockCatalogModelToOption).toHaveBeenCalledTimes(catalogModels.length);
      expect(mockUseOrganizationDefaults).not.toHaveBeenCalled();
      expect(container.textContent).toContain('AI models');
      const models = container.querySelector('[data-models]')?.getAttribute('data-models');
      expect(models).toContain('anthropic/claude-sonnet:Claude Sonnet');
      expect(models).toContain('openai/gpt:GPT');
    } finally {
      await act(() => root.unmount());
      Object.assign(globalThis, previous);
    }
  });
});
