/**
 * The appended system-prompt line for a stacked workspace (plan Phase 0).
 *
 * It is derived from the grouped repository base branch and the workspace's own
 * branch, so it can be replaced when a completed Restack result moves the base.
 * Keeping the derivation here avoids two copies of the wording drifting.
 */
const STACKED_INSTRUCTION_PREFIX = 'This workspace is stacked on ';
const STACKED_INSTRUCTION_LINE =
  /^This workspace is stacked on (?:`[^`\r\n]+`|its configured base branch)\..*(?:\r?\n)?$/m;
const SAFE_INSTRUCTION_BRANCH = /^[A-Za-z0-9._/@+,=#-]+$/;

function isSafeInstructionBranch(branch: string): boolean {
  return SAFE_INSTRUCTION_BRANCH.test(branch) && !branch.startsWith('-') && !branch.startsWith('#');
}

export function stackedWorkspaceInstruction(baseBranch: string, branch: string): string {
  const safeBase = isSafeInstructionBranch(baseBranch);
  const safeBranch = isSafeInstructionBranch(branch);
  const baseReference = safeBase ? `\`${baseBranch}\`` : 'its configured base branch';
  const pullRequestInstruction = safeBase
    ? `Open pull requests with \`--base ${baseBranch}\`.`
    : 'Open pull requests against its configured base branch.';
  const branchInstruction = safeBranch
    ? `Do not rebase or push branches other than \`${branch}\`.`
    : 'Do not rebase or push other branches.';
  return `${STACKED_INSTRUCTION_PREFIX}${baseReference}. ${pullRequestInstruction} ${branchInstruction}`;
}

/**
 * Adds the stacked instruction to any existing appended prompt. The line is
 * idempotent: a previous stacked instruction is replaced instead of duplicated.
 */
export function withStackedWorkspaceInstruction(
  existing: string | undefined,
  baseBranch: string | undefined,
  branch: string
): string | undefined {
  const withoutStacked =
    existing === undefined ? undefined : existing.replace(STACKED_INSTRUCTION_LINE, '').trim();
  if (baseBranch === undefined) {
    return withoutStacked === undefined || withoutStacked === '' ? undefined : withoutStacked;
  }
  const instruction = stackedWorkspaceInstruction(baseBranch, branch);
  return withoutStacked === undefined || withoutStacked === ''
    ? instruction
    : `${withoutStacked}\n\n${instruction}`;
}
