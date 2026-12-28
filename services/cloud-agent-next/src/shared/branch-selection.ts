/**
 * The canonical branch modes a workspace root or route can be on. The Zod wire
 * schema, the TypeScript union, server-side encoding and wrapper-side decoding
 * all derive from this list.
 */
export const CONTROL_PLANE_BRANCH_MODES = ['working', 'default', 'observed'] as const;

export type ControlPlaneBranchMode = (typeof CONTROL_PLANE_BRANCH_MODES)[number];

/**
 * Branch selection shared by the route spec, a workspace root and an attach
 * payload.
 */
export type BranchSelection = {
  branch?: string;
  requestedBranch?: string;
  branchMode?: ControlPlaneBranchMode;
};

export type BranchModeEncoding = {
  branch: string | undefined;
  /** The session's generated branch, when the selection can be in working mode. */
  generatedBranch?: string;
  /** The branch the agent switched to, when one was observed. */
  observedBranch?: string;
  /** The branch asked for at admission, which suppresses working mode. */
  requestedBranch?: string;
  /** Whether an absent branch encodes as `default` rather than unset. */
  defaultWhenUnset?: boolean;
};

/**
 * Derives the wire branch mode from a branch selection. `observed` takes
 * precedence over `working`; a requested branch suppresses `working`; an
 * absent branch encodes `default` only where the caller treats it as a
 * deliberate default.
 */
export function encodeBranchMode({
  branch,
  generatedBranch,
  observedBranch,
  requestedBranch,
  defaultWhenUnset = false,
}: BranchModeEncoding): ControlPlaneBranchMode | undefined {
  if (branch === undefined) return defaultWhenUnset ? 'default' : undefined;
  if (observedBranch !== undefined && branch === observedBranch) return 'observed';
  if (
    requestedBranch === undefined &&
    generatedBranch !== undefined &&
    branch === generatedBranch
  ) {
    return 'working';
  }
  return undefined;
}

/**
 * The branch the user asked a route to check out, for the protected-branch
 * auto-commit guard. An explicit admission branch always wins. Otherwise only a
 * legacy frame without a branch mode falls back to its `branch`; working,
 * default and observed branches are not consent, and an unrecognized runtime
 * mode fails closed.
 */
export function resolveRequestedBranch(
  selection: Pick<BranchSelection, 'branch' | 'requestedBranch' | 'branchMode'>
): string | undefined {
  if (selection.requestedBranch !== undefined) return selection.requestedBranch;
  switch (selection.branchMode) {
    case undefined:
      return selection.branch;
    case 'working':
    case 'default':
    case 'observed':
      return undefined;
    default: {
      const _exhaustive: never = selection.branchMode;
      void _exhaustive;
      return undefined;
    }
  }
}
