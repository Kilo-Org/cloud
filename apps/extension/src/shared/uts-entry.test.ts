import { describe, expect, it } from 'vitest';
import { selectUtsEntry } from './uts-entry';

describe('release side-panel entry', () => {
  it('keeps a legacy session only while no UTS session exists', () => {
    expect(selectUtsEntry({ hasLegacyAuth: true, hasUtsSession: false })).toBe('legacy');
    expect(selectUtsEntry({ hasLegacyAuth: true, hasUtsSession: true })).toBe('uts');
  });

  it('uses UTS when the install never signed in with the legacy device code', () => {
    expect(selectUtsEntry({ hasLegacyAuth: false, hasUtsSession: false })).toBe('uts');
    expect(selectUtsEntry({ hasLegacyAuth: false, hasUtsSession: true })).toBe('uts');
  });
});
