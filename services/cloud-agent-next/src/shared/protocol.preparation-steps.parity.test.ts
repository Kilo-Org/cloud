import { describe, expect, it } from 'vitest';
import { PREPARING_STEPS as SDK_PREPARING_STEPS } from '@kilocode/cloud-agent-sdk/preparation-steps';

import { PREPARING_STEPS } from './protocol.js';

describe('preparation steps parity', () => {
  it('keeps the wrapper-shared step list equal to the SDK contract', () => {
    expect(PREPARING_STEPS).toEqual(SDK_PREPARING_STEPS);
  });
});
