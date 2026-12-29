/* eslint-disable max-lines -- the prefill resolver suite covers build/append/read/resolve/describe plus the platform-qualified selection resolver */
import { describe, expect, it, vi } from 'vitest';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';

import { i18n } from '@/i18n';

import {
  appendNewSessionPrefill,
  buildContinuePrefillParams,
  buildStackedSessionHref,
  describePrefillFallback,
  isRepoSeedPending,
  type NewSessionPrefill,
  readNewSessionPrefill,
  readStackedSessionTarget,
  resolvePrefillModel,
  resolvePrefillRepoSelection,
  resolveStoredRepoSelection,
  shouldAbandonRepoSeed,
} from './new-session-prefill';

vi.mock('@/components/ui/icons', () => ({
  Bug: 'Bug',
  Code: 'Code',
  HelpCircle: 'HelpCircle',
  NotebookPen: 'NotebookPen',
  Workflow: 'Workflow',
}));

// ════════════════════════════════════════════════════════════════
// buildContinuePrefillParams
// ════════════════════════════════════════════════════════════════

describe('buildContinuePrefillParams', () => {
  it.each([
    ['https://github.com/Kilo-Org/cloud.git', 'Kilo-Org/cloud'],
    ['git@github.com:Kilo-Org/cloud.git', 'Kilo-Org/cloud'],
    ['https://github.com/owner/repo.git', 'owner/repo'],
    ['https://GitHub.com/owner/repo', 'owner/repo'],
    ['git@GitHub.com:owner/repo.git', 'owner/repo'],
  ])('extracts owner/repo from %s', (gitUrl, expected) => {
    const params = buildContinuePrefillParams({ gitUrl, mode: 'code', model: '', variant: '' });
    expect(params.repo).toBe(expected);
    expect(params.mode).toBe('code');
  });

  it.each([
    { gitUrl: null as string | null, desc: 'null' },
    { gitUrl: 'https://github.com/group/sub/repo', desc: 'too many segments' },
    { gitUrl: 'https://gitlab.com/owner/repo.git', desc: 'non-GitHub HTTPS' },
    { gitUrl: 'git@gitlab.com:owner/repo.git', desc: 'non-GitHub scp-style' },
    { gitUrl: 'https://git.example.com/owner/repo.git', desc: 'self-hosted HTTPS' },
    { gitUrl: 'git@git.example.com:owner/repo.git', desc: 'self-hosted scp-style' },
  ])('omits repo when gitUrl is $desc', ({ gitUrl }) => {
    const params = buildContinuePrefillParams({ gitUrl, mode: 'code', model: '', variant: '' });
    expect(params.repo).toBeUndefined();
  });

  it('omits empty mode/model/variant', () => {
    const params = buildContinuePrefillParams({
      gitUrl: 'https://github.com/owner/repo',
      mode: '',
      model: '',
      variant: '',
    });
    expect(params.repo).toBe('owner/repo');
    expect(params.mode).toBeUndefined();
    expect(params.model).toBeUndefined();
    expect(params.variant).toBeUndefined();
  });

  it('includes model and variant when non-empty', () => {
    const params = buildContinuePrefillParams({
      gitUrl: 'https://github.com/owner/repo',
      mode: 'plan',
      model: 'anthropic/claude-sonnet-4',
      variant: 'thinking',
    });
    expect(params.repo).toBe('owner/repo');
    expect(params.mode).toBe('plan');
    expect(params.model).toBe('anthropic/claude-sonnet-4');
    expect(params.variant).toBe('thinking');
  });
});

// ════════════════════════════════════════════════════════════════
// appendNewSessionPrefill
// ════════════════════════════════════════════════════════════════

describe('appendNewSessionPrefill', () => {
  it('uses ? when base has no query string', () => {
    const result = appendNewSessionPrefill('/agent-chat/new', { repo: 'owner/repo' });
    expect(result).toBe('/agent-chat/new?prefillRepo=owner%2Frepo');
  });

  it('uses & when base already has a query string', () => {
    const result = appendNewSessionPrefill('/agent-chat/new?organizationId=org1', {
      repo: 'owner/repo',
    });
    expect(result).toBe('/agent-chat/new?organizationId=org1&prefillRepo=owner%2Frepo');
  });

  it('encodes values with special characters', () => {
    const result = appendNewSessionPrefill('/agent-chat/new', {
      model: 'anthropic/claude-sonnet-4',
      variant: 'xhigh',
    });
    expect(result).toBe(
      '/agent-chat/new?prefillModel=anthropic%2Fclaude-sonnet-4&prefillVariant=xhigh'
    );
  });

  it.each([{ repo: '', mode: '', desc: 'empty strings' }, { desc: 'no params' }])(
    'returns base unchanged with $desc',
    params => {
      const result = appendNewSessionPrefill('/agent-chat/new', params);
      expect(result).toBe('/agent-chat/new');
    }
  );

  it('appends only non-empty params', () => {
    const result = appendNewSessionPrefill('/agent-chat/new', {
      repo: 'owner/repo',
      mode: '',
      model: 'kilo-auto/efficient',
    });
    expect(result).toBe(
      '/agent-chat/new?prefillRepo=owner%2Frepo&prefillModel=kilo-auto%2Fefficient'
    );
  });

  it('appends the prompt, the to-do id, and the to-do title after the targets', () => {
    const result = appendNewSessionPrefill('/agent-chat/new', {
      repo: 'owner/repo',
      prompt: 'Fix login\n\nSee #12 & retry',
      todoId: 'todo-1',
      todoTitle: 'Fix login',
    });
    expect(result).toBe(
      '/agent-chat/new?prefillRepo=owner%2Frepo&prefillPrompt=Fix%20login%0A%0ASee%20%2312%20%26%20retry&todoId=todo-1&prefillTodoTitle=Fix%20login'
    );
  });
});

// ════════════════════════════════════════════════════════════════
// readNewSessionPrefill
// ════════════════════════════════════════════════════════════════

describe('readNewSessionPrefill', () => {
  it('reads string params', () => {
    const prefill = readNewSessionPrefill({
      prefillRepo: 'owner/repo',
      prefillMode: 'plan',
      prefillModel: 'anthropic/claude-sonnet-4',
      prefillVariant: 'thinking',
    });
    expect(prefill).toEqual({
      mode: 'plan',
      repo: 'owner/repo',
      model: 'anthropic/claude-sonnet-4',
      variant: 'thinking',
    });
  });

  it('takes first element of array-valued params', () => {
    const prefill = readNewSessionPrefill({
      prefillRepo: ['owner/repo', 'other/repo'],
      prefillMode: ['plan'],
    });
    expect(prefill).toEqual({ mode: 'plan', repo: 'owner/repo' });
  });

  it.each([
    ['unknown', 'unknown'],
    ['architect', 'plan'],
    ['build', 'code'],
  ])('normalizes mode "%s" to "%s"', (input, expected) => {
    const prefill = readNewSessionPrefill({ prefillMode: input });
    expect(prefill.mode).toBe(expected);
  });

  it('defaults mode to code when missing', () => {
    const prefill = readNewSessionPrefill({});
    expect(prefill.mode).toBe('code');
    expect(prefill.repo).toBeUndefined();
  });

  it('treats empty strings as absent', () => {
    const prefill = readNewSessionPrefill({
      prefillRepo: '',
      prefillMode: 'debug',
      prefillModel: '',
    });
    expect(prefill).toEqual({ mode: 'debug' });
  });

  it('handles undefined params', () => {
    const prefill = readNewSessionPrefill({ prefillRepo: undefined, prefillMode: undefined });
    expect(prefill).toEqual({ mode: 'code' });
  });

  it('reads the prompt, the to-do id, and the to-do title', () => {
    const prefill = readNewSessionPrefill({
      prefillPrompt: 'Fix login\n\nnotes',
      todoId: ['todo-1', 'todo-2'],
      prefillTodoTitle: 'Fix login',
    });
    expect(prefill).toEqual({
      mode: 'code',
      prompt: 'Fix login\n\nnotes',
      todoId: 'todo-1',
      todoTitle: 'Fix login',
    });
  });

  it('treats a blank prompt, an empty to-do id, and a blank to-do title as absent', () => {
    const prefill = readNewSessionPrefill({
      prefillPrompt: '  \n ',
      todoId: '',
      prefillTodoTitle: '  ',
    });
    expect(prefill).toEqual({ mode: 'code' });
  });
});

// ════════════════════════════════════════════════════════════════
// resolvePrefillModel
// ════════════════════════════════════════════════════════════════

describe('stacked session target params', () => {
  const WORKTREE_ID = cloudAgentWorktreeIdSchema.parse(
    'worktree_11111111-1111-4111-8111-111111111111'
  );

  it('builds a personal new-session href carrying the stack target', () => {
    expect(
      buildStackedSessionHref({
        worktreeId: WORKTREE_ID,
        branch: 'feat/parent',
        repository: 'owner/repo',
        prNumber: 42,
      })
    ).toBe(
      '/(app)/agent-chat/new?stackOnWorktreeId=worktree_11111111-1111-4111-8111-111111111111&stackBranch=feat%2Fparent&stackRepository=owner%2Frepo&stackPrNumber=42'
    );
  });

  it('omits the pull request number when the parent has none', () => {
    expect(
      buildStackedSessionHref({
        worktreeId: WORKTREE_ID,
        branch: 'feat/parent',
        repository: 'owner/repo',
        prNumber: null,
      })
    ).toBe(
      '/(app)/agent-chat/new?stackOnWorktreeId=worktree_11111111-1111-4111-8111-111111111111&stackBranch=feat%2Fparent&stackRepository=owner%2Frepo'
    );
  });

  it('reads and validates the stacked target from route params', () => {
    expect(
      readStackedSessionTarget({
        stackOnWorktreeId: WORKTREE_ID,
        stackBranch: 'feat/parent',
        stackRepository: 'owner/repo',
        stackPrNumber: '42',
      })
    ).toEqual({
      worktreeId: WORKTREE_ID,
      branch: 'feat/parent',
      repository: 'owner/repo',
      prNumber: 42,
    });
  });

  it('ignores an invalid PR number and rejects an invalid or partial target', () => {
    expect(
      readStackedSessionTarget({
        stackOnWorktreeId: WORKTREE_ID,
        stackBranch: 'feat/parent',
        stackRepository: 'owner/repo',
        stackPrNumber: '12abc',
      })?.prNumber
    ).toBeNull();
    expect(
      readStackedSessionTarget({
        stackOnWorktreeId: 'workspace_11111111-1111-4111-8111-111111111111',
        stackBranch: 'feat/parent',
        stackRepository: 'owner/repo',
      })
    ).toBeNull();
    expect(
      readStackedSessionTarget({
        stackOnWorktreeId: WORKTREE_ID,
        stackBranch: '',
        stackRepository: 'owner/repo',
      })
    ).toBeNull();
    expect(
      readStackedSessionTarget({
        stackOnWorktreeId: WORKTREE_ID,
        stackBranch: 'feat/parent',
        stackRepository: '',
      })
    ).toBeNull();
  });
});

describe('resolvePrefillModel', () => {
  const catalog = [
    { id: 'anthropic/claude-sonnet-4', variants: ['default', 'thinking'] },
    { id: 'kilo-auto/efficient', variants: [] },
  ];

  it('matches exactly and keeps requested variant', () => {
    const result = resolvePrefillModel(catalog, {
      mode: 'code',
      model: 'anthropic/claude-sonnet-4',
      variant: 'thinking',
    });
    expect(result).toEqual({ model: 'anthropic/claude-sonnet-4', variant: 'thinking' });
  });

  it('falls back to first variant when requested variant is unsupported', () => {
    const result = resolvePrefillModel(catalog, {
      mode: 'code',
      model: 'anthropic/claude-sonnet-4',
      variant: 'xhigh',
    });
    expect(result).toEqual({ model: 'anthropic/claude-sonnet-4', variant: 'default' });
  });

  it('falls back to empty string variant when no variants exist', () => {
    const result = resolvePrefillModel(catalog, {
      mode: 'code',
      model: 'kilo-auto/efficient',
      variant: 'thinking',
    });
    expect(result).toEqual({ model: 'kilo-auto/efficient', variant: '' });
  });

  it.each([
    { model: 'unknown/model' },
    { model: 'anthropic/claude-sonnet-4', catOverride: [] as { id: string; variants: string[] }[] },
    { model: undefined },
    { model: '' },
  ])('returns null when model="%s"', ({ model, catOverride }) => {
    const result = resolvePrefillModel(catOverride ?? catalog, { mode: 'code', model });
    expect(result).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════
// resolvePrefillRepoSelection
// ════════════════════════════════════════════════════════════════

describe('resolvePrefillRepoSelection', () => {
  const repos = [
    { platform: 'gitlab', fullName: 'kilo-org/cloud' },
    { platform: 'bitbucket', fullName: 'kilo-org/cloud' },
    { platform: 'github', fullName: 'Kilo-Org/cloud' },
  ];

  it('selects the GitHub row and never a same-named GitLab/Bitbucket row', () => {
    const result = resolvePrefillRepoSelection(repos, { mode: 'code', repo: 'kilo-org/cloud' });
    expect(result).toBe('github:Kilo-Org/cloud');
  });

  it('returns the GitHub row when only the GitLab row shares the name', () => {
    const result = resolvePrefillRepoSelection(
      [
        { platform: 'gitlab', fullName: 'owner/repo' },
        { platform: 'github', fullName: 'owner/repo' },
      ],
      { mode: 'code', repo: 'owner/repo' }
    );
    expect(result).toBe('github:owner/repo');
  });

  it('returns null when no GitHub row matches, even if a GitLab row does', () => {
    const result = resolvePrefillRepoSelection([{ platform: 'gitlab', fullName: 'owner/repo' }], {
      mode: 'code',
      repo: 'owner/repo',
    });
    expect(result).toBeNull();
  });

  it('matches case-insensitively and returns the canonical GitHub casing', () => {
    const result = resolvePrefillRepoSelection(repos, { mode: 'code', repo: 'kilo-Org/Cloud' });
    expect(result).toBe('github:Kilo-Org/cloud');
  });

  it.each([
    { repo: 'gh/other', desc: 'no match' },
    { repo: undefined, desc: 'absent' },
    { repo: '', desc: 'empty string' },
  ])('returns null when repo is $desc', ({ repo }) => {
    expect(resolvePrefillRepoSelection(repos, { mode: 'code', repo })).toBeNull();
  });
});

describe('isRepoSeedPending', () => {
  const base = {
    prefillRepo: 'owner/repo',
    applied: false,
    selectedRepo: '',
    providerQueriesResolved: false,
  };

  it('reports a seed pending while a provider query is still in flight', () => {
    expect(isRepoSeedPending(base)).toBe(true);
  });

  it('settles once the seed has run for this mount', () => {
    expect(isRepoSeedPending({ ...base, applied: true })).toBe(false);
  });

  it('settles a prefill the resolved lists cannot satisfy instead of holding the region', () => {
    // The regression this clause exists for: the provider queries resolved and
    // no seed ran (`applied` false, no selection) because the lists have no
    // match — an error, a disconnected provider, an empty account. No seed can
    // arrive now, so reporting pending here would keep the region unsettled
    // forever: the screen would lose the rows below the section and the
    // section's own retry and reconnect controls.
    expect(isRepoSeedPending({ ...base, providerQueriesResolved: true })).toBe(false);
  });

  it('settles when the form already holds a selection', () => {
    expect(isRepoSeedPending({ ...base, selectedRepo: 'github:owner/repo' })).toBe(false);
  });

  it('settles a plain New session entry that asked for no repository', () => {
    // The regression this rule exists for: without a request in the route no
    // seed is coming, so the form must not wait for one before it paints the
    // rows below the repository section.
    expect(
      isRepoSeedPending({ ...base, prefillRepo: undefined, providerQueriesResolved: true })
    ).toBe(false);
  });
});

describe('shouldAbandonRepoSeed', () => {
  const base = {
    prefillRepo: 'owner/repo',
    applied: false,
    selectedRepo: '',
    reposSettled: false,
    providerQueriesResolved: false,
  };

  it('abandons the request once the bound settles the region without it', () => {
    // The regression this rule exists for: the lists never answer, the bound
    // settles the region, and a later answer must not mount a repository the
    // form already painted without.
    expect(shouldAbandonRepoSeed({ ...base, providerQueriesResolved: true })).toBe(true);
  });

  it('keeps waiting while the lists are still within the bound', () => {
    expect(shouldAbandonRepoSeed(base)).toBe(false);
  });

  it('leaves a request the lists can satisfy to the seed', () => {
    // `reposSettled` is the one render in which the seed runs, so dropping the
    // request there would lose a prefill that can still land.
    expect(
      shouldAbandonRepoSeed({ ...base, reposSettled: true, providerQueriesResolved: true })
    ).toBe(false);
  });

  it('does not abandon a plain New session entry', () => {
    expect(
      shouldAbandonRepoSeed({ ...base, prefillRepo: undefined, providerQueriesResolved: true })
    ).toBe(false);
  });

  it('does not abandon a request that already ran or was abandoned', () => {
    expect(shouldAbandonRepoSeed({ ...base, applied: true, providerQueriesResolved: true })).toBe(
      false
    );
  });

  it('does not abandon a request the form already satisfied', () => {
    expect(
      shouldAbandonRepoSeed({
        ...base,
        selectedRepo: 'github:owner/repo',
        providerQueriesResolved: true,
      })
    ).toBe(false);
  });
});

describe('resolveStoredRepoSelection', () => {
  const storedRepo = 'github:drain-team/kilo-backend';

  it('seeds the durable draft into an empty form', () => {
    expect(
      resolveStoredRepoSelection({ prefill: { mode: 'code' }, selectedRepo: '', storedRepo })
    ).toBe(storedRepo);
  });

  it('leaves an explicit route prefill in charge', () => {
    expect(
      resolveStoredRepoSelection({
        prefill: { mode: 'code', repo: 'drain-team/kilo-app' },
        selectedRepo: '',
        storedRepo,
      })
    ).toBeNull();
  });

  it('never overwrites a choice the person already made', () => {
    expect(
      resolveStoredRepoSelection({
        prefill: { mode: 'code' },
        selectedRepo: 'gitlab:team/other',
        storedRepo,
      })
    ).toBeNull();
  });

  it('seeds nothing when no draft is stored or it has not loaded', () => {
    expect(
      resolveStoredRepoSelection({ prefill: { mode: 'code' }, selectedRepo: '', storedRepo: null })
    ).toBeNull();
    expect(
      resolveStoredRepoSelection({ prefill: { mode: 'code' }, selectedRepo: '', storedRepo: '' })
    ).toBeNull();
  });

  it.each([
    { storedRepo: 'drain-team/kilo-backend', desc: 'unqualified' },
    { storedRepo: ':drain-team/kilo-backend', desc: 'empty provider prefix' },
    { storedRepo: 'gitea:drain-team/kilo-backend', desc: 'unknown provider' },
    { storedRepo: 'GitHub:drain-team/kilo-backend', desc: 'non-canonical provider casing' },
    { storedRepo: 'github:', desc: 'empty repository name' },
  ])('drops a stored selection that is $desc', ({ storedRepo: invalidStoredRepo }) => {
    expect(
      resolveStoredRepoSelection({
        prefill: { mode: 'code' },
        selectedRepo: '',
        storedRepo: invalidStoredRepo,
      })
    ).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════
// describePrefillFallback
// ════════════════════════════════════════════════════════════════

describe('describePrefillFallback', () => {
  const settled = { settled: true, matched: false };
  const matched = { settled: true, matched: true };
  const unsettled = { settled: false, matched: false };

  it('returns null when nothing requested (both sides unsettled)', () => {
    const note = describePrefillFallback({
      prefill: { mode: 'code' },
      repos: unsettled,
      models: unsettled,
    });
    expect(note).toBeNull();
  });

  it.each([
    {
      desc: 'repo unmatched, model not requested',
      prefill: { mode: 'code', repo: 'owner/repo' } satisfies NewSessionPrefill,
      repos: settled,
      models: unsettled,
      expected: i18n.t('agentChat.newSession.prefillRepoUnavailable', { repo: 'owner/repo' }),
    },
    {
      desc: 'model unmatched, repo not requested',
      prefill: { mode: 'code', model: 'anthropic/claude-sonnet-4' } satisfies NewSessionPrefill,
      repos: unsettled,
      models: settled,
      expected: i18n.t('agentChat.newSession.prefillModelUnavailable', {
        model: 'anthropic/claude-sonnet-4',
      }),
    },
  ])('returns per-field message when $desc', ({ prefill, repos, models, expected }) => {
    expect(describePrefillFallback({ prefill, repos, models })).toBe(expected);
  });

  it.each([
    {
      desc: 'both requested, only repos settled',
      prefill: {
        mode: 'code',
        repo: 'owner/repo',
        model: 'anthropic/claude-sonnet-4',
      } satisfies NewSessionPrefill,
      repos: settled,
      models: unsettled,
    },
    {
      desc: 'both requested, only models settled',
      prefill: {
        mode: 'code',
        repo: 'owner/repo',
        model: 'anthropic/claude-sonnet-4',
      } satisfies NewSessionPrefill,
      repos: unsettled,
      models: settled,
    },
    {
      desc: 'both matched',
      prefill: {
        mode: 'code',
        repo: 'owner/repo',
        model: 'anthropic/claude-sonnet-4',
      } satisfies NewSessionPrefill,
      repos: matched,
      models: matched,
    },
    {
      desc: 'only repo requested, matched',
      prefill: { mode: 'code', repo: 'owner/repo' } satisfies NewSessionPrefill,
      repos: matched,
      models: unsettled,
    },
    {
      desc: 'only model requested, matched',
      prefill: { mode: 'code', model: 'anthropic/claude-sonnet-4' } satisfies NewSessionPrefill,
      repos: unsettled,
      models: matched,
    },
  ])('returns null when $desc', ({ prefill, repos, models }) => {
    expect(describePrefillFallback({ prefill, repos, models })).toBeNull();
  });

  it('returns combined message when both requested + settled + both unmatched', () => {
    const note = describePrefillFallback({
      prefill: { mode: 'code', repo: 'owner/repo', model: 'anthropic/claude-sonnet-4' },
      repos: settled,
      models: settled,
    });
    expect(note).toBe(i18n.t('agentChat.newSession.prefillRepoAndModelUnavailable'));
  });
});
