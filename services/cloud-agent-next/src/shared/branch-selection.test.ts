import { describe, expect, it } from 'vitest';
import {
  CONTROL_PLANE_BRANCH_MODES,
  encodeBranchMode,
  resolveRequestedBranch,
  type ControlPlaneBranchMode,
} from './branch-selection.js';
import { branchSelectionFields } from './sandbox-control-protocol.js';

describe('CONTROL_PLANE_BRANCH_MODES', () => {
  it('is the single source of truth for the wire schema', () => {
    expect(CONTROL_PLANE_BRANCH_MODES).toEqual(['working', 'default', 'observed']);
    for (const mode of CONTROL_PLANE_BRANCH_MODES) {
      expect(branchSelectionFields.branchMode.safeParse(mode).success).toBe(true);
    }
    expect(branchSelectionFields.branchMode.safeParse('future').success).toBe(false);
  });
});

describe('encodeBranchMode', () => {
  it('encodes an absent branch as default only when the caller opts in', () => {
    expect(encodeBranchMode({ branch: undefined, defaultWhenUnset: true })).toBe('default');
    expect(encodeBranchMode({ branch: undefined })).toBeUndefined();
    expect(encodeBranchMode({ branch: undefined, defaultWhenUnset: false })).toBeUndefined();
  });

  it('prefers observed over working and requested branches', () => {
    expect(
      encodeBranchMode({
        branch: 'feature/switched',
        generatedBranch: 'feature/switched',
        observedBranch: 'feature/switched',
        requestedBranch: 'main',
      })
    ).toBe('observed');
  });

  it('encodes a generated branch as working only without a requested branch', () => {
    expect(encodeBranchMode({ branch: 'kilo/gen', generatedBranch: 'kilo/gen' })).toBe('working');
    expect(
      encodeBranchMode({
        branch: 'kilo/gen',
        generatedBranch: 'kilo/gen',
        requestedBranch: 'main',
      })
    ).toBeUndefined();
    expect(encodeBranchMode({ branch: 'feature/x', generatedBranch: 'kilo/gen' })).toBeUndefined();
  });
});

describe('resolveRequestedBranch', () => {
  it('always prefers an explicit admission branch', () => {
    for (const branchMode of [...CONTROL_PLANE_BRANCH_MODES, undefined]) {
      expect(
        resolveRequestedBranch({ branch: 'observed', branchMode, requestedBranch: 'main' })
      ).toBe('main');
    }
  });

  it('returns the branch only for a legacy selection without a branch mode', () => {
    expect(resolveRequestedBranch({ branch: 'main' })).toBe('main');
    expect(resolveRequestedBranch({})).toBeUndefined();
  });

  it('fails closed for every non-requested branch mode', () => {
    for (const branchMode of CONTROL_PLANE_BRANCH_MODES) {
      expect(resolveRequestedBranch({ branch: 'main', branchMode })).toBeUndefined();
    }
  });

  it('fails closed for an unrecognized runtime branch mode', () => {
    expect(
      resolveRequestedBranch({
        branch: 'main',
        branchMode: 'future' as ControlPlaneBranchMode,
      })
    ).toBeUndefined();
  });
});
