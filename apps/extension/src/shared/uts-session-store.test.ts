import { describe, expect, it } from 'vitest';
import { sessionChanges, utsSessionStore } from './uts-session-store';

describe('environment-separated account storage', () => {
  it('names a distinct database, lock and channel per environment', () => {
    expect(utsSessionStore('development')).toBe('kilo-uts-account-development');
    expect(utsSessionStore('production')).toBe('kilo-uts-account-production');
    expect(utsSessionStore('development')).not.toBe(utsSessionStore('production'));
    expect(sessionChanges('development').name).not.toBe(sessionChanges('production').name);
    expect(sessionChanges('production').name).toBe(utsSessionStore('production'));
  });

  it('reuses one channel per environment', () => {
    expect(sessionChanges('development')).toBe(sessionChanges('development'));
  });
});
