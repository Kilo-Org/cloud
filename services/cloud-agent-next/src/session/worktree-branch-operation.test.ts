import { describe, expect, it } from 'vitest';
import { CurrentSessionMetadataSchema } from '../persistence/session-metadata.js';
import { worktreeChangesContext } from '../sandbox-session/worktree-changes.js';
import { stackedWorkspaceInstruction } from './stacked-workspace-instruction.js';
import {
  adoptWorktreeBaseTRPCCode,
  matchesExpectedWorktree,
  nextRepositoryBase,
  withRepositoryBase,
  worktreeBranchOperationTRPCCode,
  type AdoptWorktreeBaseErrorCode,
  type WorktreeBranchOperationErrorCode,
} from './worktree-branch-operation.js';

const current = { baseBranch: 'feat/parent', baseSha: 'a'.repeat(40) };
const newSha = 'b'.repeat(40);
const WORKTREE_ID = 'worktree_12345678-1234-4123-8123-123456789012';

function sessionFixture(sessionId: string) {
  return CurrentSessionMetadataSchema.parse({
    metadataSchemaVersion: 2,
    identity: { sessionId, userId: 'user_1', createdOnPlatform: 'cloud-agent-web' },
    auth: { kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
    repository: {
      type: 'github',
      repo: 'acme/widgets',
      baseBranch: 'feat/old',
      baseSha: 'a'.repeat(40),
    },
    agent: {
      mode: 'code',
      model: 'kilo/test-model',
      appendSystemPrompt: 'Be concise.',
    },
    workspace: {
      worktreeId: WORKTREE_ID,
      branchName: 'kilo/stacked',
      sandboxId: `ses-${'0'.repeat(48)}`,
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

describe('nextRepositoryBase', () => {
  it('adopts the effective base after syncing a branch retargeted by GitHub', () => {
    expect(
      nextRepositoryBase({
        current,
        result: { baseBranch: 'feat/somewhere-else', baseSha: newSha },
      })
    ).toEqual({ baseBranch: 'feat/somewhere-else', baseSha: newSha });
  });

  it('retargets both values for a restack result', () => {
    expect(
      nextRepositoryBase({
        current,
        result: { baseBranch: 'feat/new-parent', baseSha: newSha },
      })
    ).toEqual({ baseBranch: 'feat/new-parent', baseSha: newSha });
  });

  it('keeps the current values when a completed result has none', () => {
    expect(
      nextRepositoryBase({
        current,
        result: { baseBranch: null, baseSha: null },
      })
    ).toEqual(current);
  });
});

describe('withRepositoryBase', () => {
  it('adopts the base for a second session sharing the worktree', () => {
    const s1 = sessionFixture('ses_11111111111111111111111111');
    const s2 = sessionFixture('ses_22222222222222222222222222');
    // Both chats share one SandboxDO snapshot, but each carries a copy of the base.
    expect(s1.workspace?.worktreeId).toBe(s2.workspace?.worktreeId);
    expect(worktreeChangesContext(s1, '/worktree')?.baseRef).toBe('refs/remotes/origin/feat/old');
    expect(worktreeChangesContext(s2, '/worktree')?.baseRef).toBe('refs/remotes/origin/feat/old');

    const adopted = withRepositoryBase(s2, { baseBranch: 'main', baseSha: newSha });
    expect(adopted.repository).toMatchObject({ baseBranch: 'main', baseSha: newSha });
    expect(worktreeChangesContext(adopted, '/worktree')?.baseRef).toBe('refs/remotes/origin/main');
    expect(adopted.agent?.appendSystemPrompt).toContain('--base main');
    expect(adopted.agent?.appendSystemPrompt).not.toContain('--base feat/old');
    expect(adopted.agent?.appendSystemPrompt).toContain('Be concise.');
    expect(CurrentSessionMetadataSchema.safeParse(adopted).success).toBe(true);

    // Adoption is idempotent, and the un-adopted sibling keeps its old base.
    const repeated = withRepositoryBase(adopted, { baseBranch: 'main', baseSha: newSha });
    expect(repeated).toBe(adopted);
    expect(s1.repository).toMatchObject({ baseBranch: 'feat/old' });
  });

  it('updates repository metadata for a SHA-only adoption without changing the stacked instruction branch', () => {
    const metadata = sessionFixture('ses_11111111111111111111111111');
    const first = withRepositoryBase(metadata, {
      baseBranch: 'feat/old',
      baseSha: current.baseSha,
    });
    expect(first.agent?.appendSystemPrompt).toContain('--base feat/old');

    const shaOnly = withRepositoryBase(first, { baseBranch: 'feat/old', baseSha: newSha });
    expect(shaOnly).not.toBe(first);
    expect(shaOnly.repository).toMatchObject({ baseBranch: 'feat/old', baseSha: newSha });
    expect(shaOnly.agent?.appendSystemPrompt).toBe(first.agent?.appendSystemPrompt);
    expect(shaOnly.agent?.appendSystemPrompt).toContain('--base feat/old');

    const repeated = withRepositoryBase(shaOnly, { baseBranch: 'feat/old', baseSha: newSha });
    expect(repeated).toBe(shaOnly);
  });

  it('invalidates the no-op cache when only baseSha changes', () => {
    const metadata = sessionFixture('ses_11111111111111111111111111');
    const adopted = withRepositoryBase(metadata, {
      baseBranch: 'feat/old',
      baseSha: current.baseSha,
    });
    expect(withRepositoryBase(adopted, { baseBranch: 'feat/old', baseSha: current.baseSha })).toBe(
      adopted
    );

    const shaChanged = withRepositoryBase(adopted, { baseBranch: 'feat/old', baseSha: newSha });
    expect(shaChanged).not.toBe(adopted);
    expect(shaChanged.repository?.baseSha).toBe(newSha);
    expect(shaChanged.repository?.baseBranch).toBe('feat/old');
  });

  it('invalidates the no-op cache when only baseBranch changes', () => {
    const metadata = sessionFixture('ses_11111111111111111111111111');
    const adopted = withRepositoryBase(metadata, {
      baseBranch: 'feat/old',
      baseSha: current.baseSha,
    });
    expect(withRepositoryBase(adopted, { baseBranch: 'feat/old', baseSha: current.baseSha })).toBe(
      adopted
    );

    const branchChanged = withRepositoryBase(adopted, {
      baseBranch: 'main',
      baseSha: current.baseSha,
    });
    expect(branchChanged).not.toBe(adopted);
    expect(branchChanged.repository?.baseBranch).toBe('main');
    expect(branchChanged.agent?.appendSystemPrompt).toContain('--base main');
  });

  it('invalidates a cached no-op when repository metadata changes in place', () => {
    const metadata = sessionFixture('ses_11111111111111111111111111');
    const adopted = withRepositoryBase(metadata, {
      baseBranch: 'feat/old',
      baseSha: current.baseSha,
    });
    expect(withRepositoryBase(adopted, { baseBranch: 'feat/old', baseSha: current.baseSha })).toBe(
      adopted
    );

    if (adopted.repository === undefined) throw new Error('Expected repository metadata');
    adopted.repository.baseSha = newSha;

    const refreshed = withRepositoryBase(adopted, {
      baseBranch: 'feat/old',
      baseSha: current.baseSha,
    });
    expect(refreshed).not.toBe(adopted);
    expect(refreshed.repository?.baseSha).toBe(current.baseSha);
  });

  it('adds a missing stacked instruction when adopting the same base', () => {
    const metadata = sessionFixture('ses_11111111111111111111111111');
    const expectedInstruction = stackedWorkspaceInstruction('feat/old', 'kilo/stacked');

    const adopted = withRepositoryBase(metadata, {
      baseBranch: 'feat/old',
      baseSha: 'a'.repeat(40),
    });

    expect(adopted).not.toBe(metadata);
    expect(adopted.repository).toMatchObject({ baseBranch: 'feat/old', baseSha: 'a'.repeat(40) });
    expect(adopted.agent?.appendSystemPrompt).toBe(`Be concise.\n\n${expectedInstruction}`);
    expect(CurrentSessionMetadataSchema.safeParse(adopted).success).toBe(true);
  });

  it.each([
    [
      'stale base',
      'Be concise.\n\nThis workspace is stacked on `feat/stale`. Open pull requests with `--base feat/stale`. Do not rebase or push branches other than `kilo/stacked`.',
    ],
    [
      'stale branch',
      'Be concise.\n\nThis workspace is stacked on `feat/old`. Open pull requests with `--base feat/old`. Do not rebase or push branches other than `kilo/stale`.',
    ],
  ])('replaces a stacked instruction naming a %s when adopting the same base', (_, prompt) => {
    const metadata = sessionFixture('ses_11111111111111111111111111');
    const expectedInstruction = stackedWorkspaceInstruction('feat/old', 'kilo/stacked');
    const withPrompt = {
      ...metadata,
      agent: { ...metadata.agent!, appendSystemPrompt: prompt },
    };

    const adopted = withRepositoryBase(withPrompt, {
      baseBranch: 'feat/old',
      baseSha: 'a'.repeat(40),
    });

    expect(adopted).not.toBe(withPrompt);
    expect(adopted.repository).toEqual(withPrompt.repository);
    expect(adopted.agent?.appendSystemPrompt).toBe(`Be concise.\n\n${expectedInstruction}`);
    expect(adopted.agent?.appendSystemPrompt?.match(/This workspace is stacked on/g)).toHaveLength(
      1
    );
    expect(CurrentSessionMetadataSchema.safeParse(adopted).success).toBe(true);
  });

  it('returns the same metadata when the base and stacked instruction are already current', () => {
    const metadata = sessionFixture('ses_11111111111111111111111111');
    const expectedInstruction = stackedWorkspaceInstruction('feat/old', 'kilo/stacked');
    const withPrompt = {
      ...metadata,
      agent: {
        ...metadata.agent!,
        appendSystemPrompt: `Be concise.\n\n${expectedInstruction}`,
      },
    };
    const base = { baseBranch: 'feat/old', baseSha: 'a'.repeat(40) };

    const first = withRepositoryBase(withPrompt, base);
    const second = withRepositoryBase(first, base);

    expect(first).toBe(withPrompt);
    expect(second).toBe(withPrompt);
    expect(CurrentSessionMetadataSchema.safeParse(first).success).toBe(true);
  });
});

describe('worktree operation error code mapping', () => {
  it.each<[WorktreeBranchOperationErrorCode, string]>([
    ['not_a_worktree_session', 'BAD_REQUEST'],
    ['sandbox_not_ready', 'SERVICE_UNAVAILABLE'],
    ['operation_outcome_unknown', 'INTERNAL_SERVER_ERROR'],
    ['operation_failed', 'INTERNAL_SERVER_ERROR'],
    ['invalid_result', 'INTERNAL_SERVER_ERROR'],
  ])('maps branch operation failure code %s to %s', (code, expected) => {
    expect(worktreeBranchOperationTRPCCode(code)).toBe(expected);
  });

  it.each<[AdoptWorktreeBaseErrorCode, string]>([
    ['worktree_mismatch', 'BAD_REQUEST'],
    ['invalid_metadata', 'INTERNAL_SERVER_ERROR'],
  ])('maps base adoption failure code %s to %s', (code, expected) => {
    expect(adoptWorktreeBaseTRPCCode(code)).toBe(expected);
  });
});

describe('matchesExpectedWorktree', () => {
  it('requires the exact worktree, including rejecting a sibling or a missing id', () => {
    const metadata = sessionFixture('ses_11111111111111111111111111');
    expect(matchesExpectedWorktree(metadata, WORKTREE_ID)).toBe(true);
    expect(matchesExpectedWorktree(metadata, `${WORKTREE_ID}-other`)).toBe(false);
    expect(matchesExpectedWorktree(null, WORKTREE_ID)).toBe(false);
  });
});
