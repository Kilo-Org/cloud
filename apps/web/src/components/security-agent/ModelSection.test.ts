import { describe, expect, it } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelComboboxProps } from '@/components/shared/ModelCombobox';
import { ModelSection } from './SecurityConfigSections';
import { buildSecurityConfigFormState } from './security-config-types';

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

function renderPickers(models: ModelComboboxProps['models']) {
  pickers.clear();
  renderToStaticMarkup(
    React.createElement(ModelSection, {
      state: buildSecurityConfigFormState({
        triageModelSlug: 'vendor/retired',
        analysisModelSlug: 'vendor/current',
        remediationModelSlug: 'vendor/retired-remediation',
        autoRemediationEnabled: false,
      }),
      setState: jest.fn(),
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
});
