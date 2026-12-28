import { describe, expect, it } from 'vitest';
import { TERMS_REQUIRED_MESSAGE } from './terms-required';

describe('TERMS_REQUIRED_MESSAGE', () => {
  it('pins the wire message shared by the server gate and mobile classifier', () => {
    expect(TERMS_REQUIRED_MESSAGE).toBe('terms_required');
  });
});
