import { describe, expect, it } from 'vitest';
import {
  MODEL_CAPABILITIES_KV_KEY,
  ModelCapabilitiesCacheRowSchema,
  isModelCapabilitiesCacheValue,
} from './model-capabilities';

describe('model capability cache contract', () => {
  it('keeps the persisted KV key stable', () => {
    expect(MODEL_CAPABILITIES_KV_KEY).toBe('model_capabilities_v2');
  });

  it('accepts legacy rows with absent or null isActive and tombstones', () => {
    expect(
      ModelCapabilitiesCacheRowSchema.safeParse({
        inputModalities: ['text'],
        contextLength: 8192,
      }).success
    ).toBe(true);
    expect(
      ModelCapabilitiesCacheRowSchema.safeParse({
        inputModalities: [],
        contextLength: null,
        isActive: null,
        absent: true,
      }).success
    ).toBe(true);
  });

  it('rejects malformed rows, empty model ids, and non-object cache values', () => {
    expect(
      ModelCapabilitiesCacheRowSchema.safeParse({
        inputModalities: [1],
        contextLength: 8192,
      }).success
    ).toBe(false);
    expect(
      isModelCapabilitiesCacheValue({ '': { inputModalities: ['text'], contextLength: null } })
    ).toBe(false);
    expect(isModelCapabilitiesCacheValue([])).toBe(false);
    expect(isModelCapabilitiesCacheValue(null)).toBe(false);
    expect(
      isModelCapabilitiesCacheValue({
        'a/chat': { inputModalities: ['text'], contextLength: null, absent: 'yes' },
      })
    ).toBe(false);
  });
});
