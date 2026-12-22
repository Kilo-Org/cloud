import { describe, expect, it } from 'vitest';
import { isModelInUnavailableSet, parseUnavailableModelIdParts } from './unavailable-model-id';

describe('parseUnavailableModelIdParts', () => {
  it('splits variants after the final slash and keeps namespace colons in the base', () => {
    expect(parseUnavailableModelIdParts('synthetic/hf:vendor/model:free:Online')).toEqual({
      base: 'synthetic/hf:vendor/model',
      variants: ['free', 'online'],
    });
    expect(parseUnavailableModelIdParts('  Vendor/Model:FREE  ')).toEqual({
      base: 'vendor/model',
      variants: ['free'],
    });
    expect(parseUnavailableModelIdParts('vendor/model')).toEqual({
      base: 'vendor/model',
      variants: [],
    });
  });
});

describe('isModelInUnavailableSet', () => {
  const unavailableModelIds = new Set([
    'vendor/bare',
    'vendor/free:free',
    'synthetic/hf:vendor/model',
  ]);

  it('blocks a bare unavailable entry and every variant of it', () => {
    for (const modelId of [
      'vendor/bare',
      'vendor/bare:free',
      'vendor/bare:online',
      'vendor/bare:free:online',
      'VENDOR/BARE:Online',
      '  vendor/bare:FREE  ',
    ]) {
      expect(isModelInUnavailableSet(unavailableModelIds, modelId)).toBe(true);
    }
  });

  it('blocks chained variants that include every listed suffix', () => {
    for (const modelId of [
      'vendor/free:free',
      'vendor/free:free:online',
      'vendor/free:online:free',
    ]) {
      expect(isModelInUnavailableSet(unavailableModelIds, modelId)).toBe(true);
    }
    for (const modelId of [
      'vendor/free',
      'vendor/free:online',
      'vendor/free:nitro',
      'vendor/other:free',
    ]) {
      expect(isModelInUnavailableSet(unavailableModelIds, modelId)).toBe(false);
    }
  });

  it('keeps namespace colons before the final slash as part of the model id', () => {
    expect(isModelInUnavailableSet(unavailableModelIds, 'synthetic/hf:vendor/model')).toBe(true);
    expect(isModelInUnavailableSet(unavailableModelIds, 'synthetic/hf:vendor/model:free')).toBe(
      true
    );
    expect(isModelInUnavailableSet(unavailableModelIds, 'synthetic/hf:other/model')).toBe(false);
  });
});
