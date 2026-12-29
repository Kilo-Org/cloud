import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { describe, expect, it } from 'vitest';

import {
  defaultModelSelectionEquals,
  defaultModelUpdate,
  filterDefaultModelChoices,
  initialDefaultModelSelection,
  isOrganizationAutoModel,
} from './default-model';

const ORGANIZATION_AUTO_ID = KILO_AUTO_MODEL_TIERS.organization.id;

describe('filterDefaultModelChoices', () => {
  it('excludes Organization Auto from selectable default-model choices', () => {
    const models = [
      { id: ORGANIZATION_AUTO_ID, name: 'Organization Auto' },
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
      { id: 'openai/gpt-5', name: 'GPT-5' },
    ];

    expect(filterDefaultModelChoices(models).map(model => model.id)).toEqual([
      'anthropic/claude-sonnet-4',
      'openai/gpt-5',
    ]);
  });

  it('keeps concrete auto tiers selectable', () => {
    const models = [
      { id: KILO_AUTO_MODEL_TIERS.balanced.id, name: 'Auto Balanced' },
      { id: 'openai/gpt-5', name: 'GPT-5' },
    ];

    expect(filterDefaultModelChoices(models).map(model => model.id)).toEqual([
      KILO_AUTO_MODEL_TIERS.balanced.id,
      'openai/gpt-5',
    ]);
  });
});

describe('initialDefaultModelSelection', () => {
  it('starts a missing default on the global default', () => {
    expect(initialDefaultModelSelection(undefined)).toEqual({ kind: 'global' });
  });

  it('starts a concrete default on that model', () => {
    expect(initialDefaultModelSelection('anthropic/claude-sonnet-4')).toEqual({
      kind: 'specific',
      modelId: 'anthropic/claude-sonnet-4',
    });
  });

  it('starts Organization Auto unselected so the admin picks a concrete behavior', () => {
    expect(initialDefaultModelSelection(ORGANIZATION_AUTO_ID)).toBeNull();
    expect(isOrganizationAutoModel(ORGANIZATION_AUTO_ID)).toBe(true);
    expect(isOrganizationAutoModel('anthropic/claude-sonnet-4')).toBe(false);
  });
});

describe('defaultModelUpdate', () => {
  it('sends a specific model with the concrete model id', () => {
    expect(defaultModelUpdate({ kind: 'specific', modelId: 'openai/gpt-5' })).toEqual({
      behavior: 'specific',
      specific_model: 'openai/gpt-5',
    });
  });

  it('sends a reset to the global default without a model id', () => {
    expect(defaultModelUpdate({ kind: 'global' })).toEqual({ behavior: 'global' });
  });
});

describe('defaultModelSelectionEquals', () => {
  it('compares selections by kind and concrete model', () => {
    expect(defaultModelSelectionEquals({ kind: 'global' }, { kind: 'global' })).toBe(true);
    expect(
      defaultModelSelectionEquals(
        { kind: 'specific', modelId: 'openai/gpt-5' },
        { kind: 'specific', modelId: 'openai/gpt-5' }
      )
    ).toBe(true);
    expect(
      defaultModelSelectionEquals(
        { kind: 'specific', modelId: 'openai/gpt-5' },
        { kind: 'specific', modelId: 'anthropic/claude-sonnet-4' }
      )
    ).toBe(false);
    expect(defaultModelSelectionEquals({ kind: 'global' }, null)).toBe(false);
  });
});
