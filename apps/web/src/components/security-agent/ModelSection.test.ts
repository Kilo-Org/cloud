import { describe, expect, it } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelComboboxProps } from '@/components/shared/ModelCombobox';
import { ModelSection } from './SecurityConfigSections';
import {
  buildSecurityConfigFormState,
  type SecurityConfigFormState,
} from './security-config-types';
import { withSelectedModel } from './security-model-options';

const pickers = new Map<string | undefined, ModelComboboxProps>();

jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: (props: ModelComboboxProps) => {
    pickers.set(props.label, props);
    return null;
  },
}));

Object.assign(globalThis, { React });

const catalog = [
  { id: 'kilo-auto/efficient', name: 'Kilo Auto Efficient' },
  { id: 'vendor/current', name: 'Current' },
];

function renderPickers(
  models: ModelComboboxProps['models'],
  setState: React.Dispatch<React.SetStateAction<SecurityConfigFormState>> = jest.fn()
) {
  pickers.clear();
  renderToStaticMarkup(
    React.createElement(ModelSection, {
      state: buildSecurityConfigFormState({
        triageModelSlug: 'vendor/retired',
        analysisModelSlug: 'vendor/current',
        remediationModelSlug: 'vendor/retired-remediation',
        autoRemediationEnabled: false,
      }),
      setState,
      models,
      isLoading: false,
    })
  );
  return {
    triage: pickers.get('Triage model'),
    analysis: pickers.get('Analysis model'),
    remediation: pickers.get('Remediation model'),
  };
}

describe('ModelSection', () => {
  it('offers only the available models when the stored model is one of them', () => {
    const { analysis } = renderPickers(catalog);

    expect(analysis?.models).toEqual(catalog);
    expect(analysis?.helperText).toBe('Used for sandbox analysis and final extraction.');
  });

  it('keeps a stored model that is no longer offered visible and marks it unavailable', () => {
    const { triage } = renderPickers(catalog);

    expect(triage?.value).toBe('vendor/retired');
    expect(triage?.models).toEqual([
      { id: 'vendor/retired', name: 'vendor/retired', unavailable: true },
      ...catalog,
    ]);
    expect(triage?.helperText).toContain('not in your available models');
  });

  it('shows the stored remediation model while Auto Remediation is off', () => {
    const { remediation } = renderPickers(catalog);

    expect(remediation?.value).toBe('vendor/retired-remediation');
    expect(remediation?.models[0]).toEqual({
      id: 'vendor/retired-remediation',
      name: 'vendor/retired-remediation',
      unavailable: true,
    });
  });

  it('shows the stored model without judging its availability when there is no catalog', () => {
    const { triage } = renderPickers([]);

    expect(triage?.models).toEqual([{ id: 'vendor/retired', name: 'vendor/retired' }]);
    expect(triage?.helperText).toContain('No other models were found');
  });

  it('does not add an option for an empty stored model', () => {
    expect(withSelectedModel(catalog, '')).toBe(catalog);
  });

  it('stores a selection under the role of its picker', () => {
    let state = buildSecurityConfigFormState(undefined);
    const { triage, analysis, remediation } = renderPickers(catalog, update => {
      state = typeof update === 'function' ? update(state) : update;
    });

    triage?.onValueChange('vendor/triage');
    analysis?.onValueChange('vendor/analysis');
    remediation?.onValueChange('vendor/remediation');

    expect(state).toMatchObject({
      triageModelSlug: 'vendor/triage',
      analysisModelSlug: 'vendor/analysis',
      remediationModelSlug: 'vendor/remediation',
    });
  });
});
