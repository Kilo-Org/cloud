import { describe, expect, it } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SecurityConfigForm } from './SecurityConfigForm';
import {
  buildSecurityConfigFormState,
  buildSecurityConfigSavePayload,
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
