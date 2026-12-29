import { describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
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
jest.mock('@/components/cloud-agent/hooks/useOrganizationModels', () => ({
  useOrganizationModels: () => ({ modelOptions: [], isLoadingModels: false }),
}));
jest.mock('./SecurityAgentContext', () => ({
  useSecurityAgent: () => ({ trackUiInteraction: jest.fn() }),
}));
jest.mock('@/components/shared/ModelCombobox', () => ({ ModelCombobox: () => null }));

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

  it('defaults autoRemediationRequireApproval to true when the config omits it', () => {
    const formState = buildSecurityConfigFormState(undefined);

    expect(formState.autoRemediationRequireApproval).toBe(true);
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
      autoRemediationRequireApproval: true,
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
      initialConfig: buildSecurityConfigFormState(undefined),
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
  const initialConfig = buildSecurityConfigFormState(undefined);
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
