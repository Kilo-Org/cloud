import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';

import {
  buildDefaultModelAccessSaveAction,
  type DefaultModelAccessPolicy,
  defaultModelAccessSummaryText,
  resolveDefaultModelAccessMode,
  resolveDefaultModelAccessPolicy,
  summarizeDefaultModelAccessPolicy,
} from './default-model-access-policy';

const SELECTED_POLICY: DefaultModelAccessPolicy = {
  type: 'model_access',
  data: {
    mode: 'selected',
    model_allow_list: ['anthropic/claude-sonnet-4', 'openai/gpt-5'],
    provider_allow_list: ['anthropic'],
  },
};

describe('default model access policy helpers', () => {
  it('resolves the saved model-access policy and its mode', () => {
    expect(resolveDefaultModelAccessPolicy(undefined)).toBeUndefined();
    const nonePolicy: DefaultModelAccessPolicy = {
      type: 'model_access',
      data: { mode: 'none' },
    };
    expect(resolveDefaultModelAccessPolicy([nonePolicy])).toEqual(nonePolicy);
    expect(resolveDefaultModelAccessMode(undefined)).toBe('default');
    expect(resolveDefaultModelAccessMode(SELECTED_POLICY)).toBe('selected');
  });

  it('summarizes default, all, none and selected policies', () => {
    expect(summarizeDefaultModelAccessPolicy(undefined)).toEqual({ kind: 'default' });
    expect(
      summarizeDefaultModelAccessPolicy({ type: 'model_access', data: { mode: 'all' } })
    ).toEqual({ kind: 'all' });
    expect(
      summarizeDefaultModelAccessPolicy({ type: 'model_access', data: { mode: 'none' } })
    ).toEqual({ kind: 'none' });
    expect(summarizeDefaultModelAccessPolicy(SELECTED_POLICY)).toEqual({
      kind: 'selected',
      modelCount: 2,
      providerCount: 1,
    });
    expect(defaultModelAccessSummaryText(i18n.t, SELECTED_POLICY)).toBe('Models: 2, Providers: 1');
    expect(defaultModelAccessSummaryText(i18n.t, undefined)).toBe('Use default policy');
  });

  it('removes the policy for the default mode', () => {
    expect(buildDefaultModelAccessSaveAction('default', SELECTED_POLICY)).toEqual({
      kind: 'remove',
      policyType: 'model_access',
    });
  });

  it('sets all and none policies explicitly', () => {
    expect(buildDefaultModelAccessSaveAction('all', undefined)).toEqual({
      kind: 'set',
      policy: { type: 'model_access', data: { mode: 'all' } },
    });
    expect(buildDefaultModelAccessSaveAction('none', undefined)).toEqual({
      kind: 'set',
      policy: { type: 'model_access', data: { mode: 'none' } },
    });
  });

  it('preserves an existing selected policy allow list when saving selected', () => {
    const action = buildDefaultModelAccessSaveAction('selected', SELECTED_POLICY);
    expect(action).toEqual({ kind: 'set', policy: SELECTED_POLICY });
    if (action.kind !== 'set' || action.policy.data.mode !== 'selected') {
      throw new Error('expected a selected policy action');
    }
    expect(action.policy.data.model_allow_list).not.toBe(
      SELECTED_POLICY.data.mode === 'selected' ? SELECTED_POLICY.data.model_allow_list : undefined
    );
    expect(action.policy.data.provider_allow_list).not.toBe(
      SELECTED_POLICY.data.mode === 'selected'
        ? SELECTED_POLICY.data.provider_allow_list
        : undefined
    );
  });
});
