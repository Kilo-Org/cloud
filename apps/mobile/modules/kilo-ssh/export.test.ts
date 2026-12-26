import { beforeEach, describe, expect, it, vi } from 'vitest';

import { exportMinPassphraseChars } from './src/export';

const native = vi.hoisted(() => ({
  exportMinPassphraseChars: undefined as undefined | (() => number),
}));

vi.mock('expo', () => ({
  // oxlint-disable-next-line typescript/no-extraneous-class -- the expo mock needs a base class for the module's declared native class
  NativeModule: class {},
  requireNativeModule: () => native,
}));

beforeEach(() => {
  vi.resetAllMocks();
  native.exportMinPassphraseChars = undefined;
});

describe('exportMinPassphraseChars', () => {
  it('returns the minimum reported by the native core', () => {
    native.exportMinPassphraseChars = () => 10;

    expect(exportMinPassphraseChars()).toBe(10);
  });

  it('falls back to the legacy minimum when the native binding is absent', () => {
    expect(exportMinPassphraseChars()).toBe(8);
  });
});
