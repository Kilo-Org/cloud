import { beforeEach, describe, expect, it } from 'vitest';

import { applyMergeSuccessEffects } from './merge-success-effects';
import { MergeNotCompletedError } from './merge-result-error';
import {
  clearAllMergePartialSuccess,
  consumeMergePartialSuccess,
} from './merge-result-banner-store';

const REF = { platform: 'github', owner: 'octocat', repo: 'hello', number: 1 } as const;

beforeEach(() => {
  clearAllMergePartialSuccess();
});

describe('applyMergeSuccessEffects', () => {
  it('partial success writes the banner and celebrates', () => {
    const result = {
      merged: true,
      sha: 'sha',
      branchDeleted: false,
      branchDeleteError: 'Reference does not exist',
    } as const;

    const { celebrate } = applyMergeSuccessEffects(result, REF);

    expect(celebrate).toBe(true);
    expect(consumeMergePartialSuccess(REF)).toEqual({ reason: 'Reference does not exist' });
  });

  it('clean success celebrates without writing a banner', () => {
    const result = { merged: true, sha: 'sha', branchDeleted: true } as const;

    const { celebrate } = applyMergeSuccessEffects(result, REF);

    expect(celebrate).toBe(true);
    expect(consumeMergePartialSuccess(REF)).toBeNull();
  });

  it('incomplete result throws MergeNotCompletedError without writing a banner', () => {
    const result = { merged: false, sha: 'sha', branchDeleted: false } as const;

    expect(() => applyMergeSuccessEffects(result, REF)).toThrow(MergeNotCompletedError);
    expect(consumeMergePartialSuccess(REF)).toBeNull();
  });
});
