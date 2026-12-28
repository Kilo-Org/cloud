import { describe, expect, it } from 'vitest';

import { OrganizationDefaultsResponseSchema } from './organization-defaults';

describe('OrganizationDefaultsResponseSchema', () => {
  it('parses a default model with a free model id', () => {
    const body = { defaultModel: 'priced/model', defaultFreeModel: 'free/model' };
    expect(OrganizationDefaultsResponseSchema.parse(body)).toEqual(body);
  });

  it('preserves a null free model when policy blocks it', () => {
    expect(
      OrganizationDefaultsResponseSchema.parse({
        defaultModel: 'priced/model',
        defaultFreeModel: null,
      })
    ).toEqual({ defaultModel: 'priced/model', defaultFreeModel: null });
  });

  it('accepts a legacy body that omits defaultFreeModel', () => {
    expect(OrganizationDefaultsResponseSchema.parse({ defaultModel: 'priced/model' })).toEqual({
      defaultModel: 'priced/model',
    });
  });

  it('rejects a body missing defaultModel', () => {
    expect(() => OrganizationDefaultsResponseSchema.parse({})).toThrow();
  });

  it('rejects a non-string free model', () => {
    expect(() =>
      OrganizationDefaultsResponseSchema.parse({
        defaultModel: 'priced/model',
        defaultFreeModel: 42,
      })
    ).toThrow();
  });

  it('ignores extra fields', () => {
    expect(OrganizationDefaultsResponseSchema.parse({ defaultModel: 'm', extra: true })).toEqual({
      defaultModel: 'm',
    });
  });
});
