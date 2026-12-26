import { describe, expect, it } from 'vitest';

import { resolveSessionComposerDisabled } from './session-composer-disabled';

const idleInput = {
  isReadOnly: false,
  shouldShowLoading: false,
  hasBlockingInteraction: false,
  requiresModel: false,
  hasModel: true,
};

describe('resolveSessionComposerDisabled', () => {
  it('returns false for a writable idle session', () => {
    expect(resolveSessionComposerDisabled(idleInput)).toBe(false);
  });

  it('returns true when read-only', () => {
    expect(resolveSessionComposerDisabled({ ...idleInput, isReadOnly: true })).toBe(true);
  });

  it('returns true while loading', () => {
    expect(resolveSessionComposerDisabled({ ...idleInput, shouldShowLoading: true })).toBe(true);
  });

  it('returns true when a blocking interaction is active', () => {
    expect(resolveSessionComposerDisabled({ ...idleInput, hasBlockingInteraction: true })).toBe(
      true
    );
  });

  it('returns true when a model is required but missing', () => {
    expect(
      resolveSessionComposerDisabled({ ...idleInput, requiresModel: true, hasModel: false })
    ).toBe(true);
  });

  it('returns false when a model is required and present', () => {
    expect(
      resolveSessionComposerDisabled({ ...idleInput, requiresModel: true, hasModel: true })
    ).toBe(false);
  });
});
