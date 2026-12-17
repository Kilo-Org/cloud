import { describe, expect, it } from '@jest/globals';
import {
  buildAutoModelPreviewInput,
  canPreviewAutoModel,
  formatEstimatedCost,
  isAutoModelId,
  modelKindOf,
  normalizePreviewModelId,
  profileForAutoModel,
} from './model-utils';

describe('auto-model-preview model utils', () => {
  it('strips optional kilo/ prefix when normalizing model IDs', () => {
    expect(normalizePreviewModelId('kilo/kilo-auto/efficient')).toBe('kilo-auto/efficient');
    expect(normalizePreviewModelId('kilo/anthropic/claude-opus-4.6')).toBe(
      'anthropic/claude-opus-4.6'
    );
    expect(normalizePreviewModelId('anthropic/claude-opus-4.6')).toBe('anthropic/claude-opus-4.6');
    expect(normalizePreviewModelId(undefined)).toBe('');
  });

  it('detects auto models vs explicit models', () => {
    expect(isAutoModelId('kilo-auto/efficient')).toBe(true);
    expect(isAutoModelId('kilo/kilo-auto/frontier')).toBe(true);
    expect(isAutoModelId('kilo-auto/free')).toBe(true);
    expect(isAutoModelId('kilo-auto/custom/org-router')).toBe(true);
    expect(isAutoModelId('kilo-auto/small')).toBe(true);
    expect(isAutoModelId('auto-efficient')).toBe(true);

    expect(isAutoModelId('anthropic/claude-opus-4.6')).toBe(false);
    expect(isAutoModelId('kilo/anthropic/claude-sonnet-4.6')).toBe(false);
    expect(isAutoModelId(undefined)).toBe(false);
  });

  it('derives frontier vs efficient profile for auto models', () => {
    expect(profileForAutoModel('kilo-auto/efficient')).toBe('efficient');
    expect(profileForAutoModel('kilo/kilo-auto/frontier')).toBe('frontier');
    expect(profileForAutoModel('kilo-auto/free')).toBe('efficient');
    expect(profileForAutoModel('anthropic/claude-opus-4.6')).toBeUndefined();
    expect(profileForAutoModel(undefined)).toBeUndefined();
  });

  it('enables preview after typing a prompt regardless of selected model', () => {
    expect(canPreviewAutoModel({ text: '', disabled: false })).toBe(false);
    expect(canPreviewAutoModel({ text: '   \n ', disabled: false })).toBe(false);
    expect(canPreviewAutoModel({ text: 'Refactor auth helper', disabled: true })).toBe(false);
    expect(canPreviewAutoModel({ text: 'Refactor auth helper', disabled: false })).toBe(true);
  });

  it('classifies privacy-safe model kinds for telemetry', () => {
    expect(modelKindOf('kilo-auto/efficient')).toBe('auto_efficient');
    expect(modelKindOf('kilo/kilo-auto/frontier')).toBe('auto_frontier');
    expect(modelKindOf('kilo-auto/free')).toBe('auto_other');
    expect(modelKindOf('anthropic/claude-opus-4.6')).toBe('explicit');
    expect(modelKindOf(undefined)).toBe('unknown');
  });

  it('formats estimated cost values consistently', () => {
    expect(formatEstimatedCost(0.04)).toBe('~$0.04');
    expect(formatEstimatedCost(0.16)).toBe('~$0.16');
    expect(formatEstimatedCost(0.002)).toBe('<$0.01');
    expect(formatEstimatedCost(0)).toBe('$0.00');
    expect(formatEstimatedCost(null)).toBe('Not available.');
  });

  it('builds preview payload with explicit model metadata (including variant) or auto profile', () => {
    expect(
      buildAutoModelPreviewInput({
        prompt: '  Refactor auth helper  ',
        model: 'kilo/anthropic/claude-opus-4.6',
        variant: 'high',
        models: [{ id: 'anthropic/claude-opus-4.6', name: 'Claude Opus 4.6' }],
        agent: 'code',
      })
    ).toEqual({
      prompt: 'Refactor auth helper',
      agent: 'code',
      currentModel: {
        providerID: 'kilo',
        id: 'anthropic/claude-opus-4.6',
        name: 'Claude Opus 4.6',
        variant: 'high',
      },
    });

    expect(
      buildAutoModelPreviewInput({
        prompt: 'Refactor auth helper',
        model: 'kilo-auto/frontier',
        variant: 'high',
        models: [{ id: 'kilo-auto/frontier', name: 'Auto Frontier' }],
        agent: 'code',
      })
    ).toEqual({
      prompt: 'Refactor auth helper',
      agent: 'code',
      profile: 'frontier',
    });
  });
});
