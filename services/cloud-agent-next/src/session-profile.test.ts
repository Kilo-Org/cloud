import { describe, expect, it } from 'vitest';
import * as sessionProfile from './session-profile.js';

describe('session-profile', () => {
  it('does not export a duplicate mode validator', () => {
    expect('validateModeAgainstRuntimeAgents' in sessionProfile).toBe(false);
  });
});
