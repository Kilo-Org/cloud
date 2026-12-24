import { describe, expect, it } from 'vitest';
import { classifyBindingCaller } from './binding-caller.js';

describe('classifyBindingCaller', () => {
  it.each([
    [{ caller: 'worker-a' }, 'allowed'],
    [{ caller: 'worker-b' }, 'refused'],
    [{ caller: 'WORKER-A' }, 'refused'],
    [{ caller: '' }, 'refused'],
    [{ caller: null }, 'refused'],
    [{ caller: ['worker-a'] }, 'refused'],
    [{}, 'unnamed'],
    [undefined, 'unnamed'],
    [null, 'unnamed'],
  ] as const)('classifies %j as %s', (props, expected) => {
    expect(classifyBindingCaller(props, ['worker-a'])).toBe(expected);
  });
});
