import { describe, expect, it, vi } from 'vitest';

import {
  buildPrepareSessionInput,
  buildSubmitInput,
  filterIndexedRepositories,
  indexRepositories,
  submitBlockedReason,
} from './agents-new-session';

/* eslint-disable jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- WXT virtual module has no importable runtime type in Vitest. */
// Agents-new-session transitively imports the WXT '#imports' virtual module.
// Stub it so the graph loads under Vitest.
vi.mock('#imports', () => ({
  browser: { runtime: { sendMessage: vi.fn() }, tabs: { query: vi.fn() } },
  storage: {
    getItem: vi.fn(),
    setItem: vi.fn(),
    watch: vi.fn(() => () => {
      /* No-op unwatch */
    }),
  },
}));

describe('buildSubmitInput helper', () => {
  const baseParams = {
    initialMessageId: 'msg_123',
    prompt: 'Hello world',
    selectedModel: 'gpt-4',
    selectedRepo: 'owner/repo',
    selectedVariant: '',
  };

  it('returns mode "code"', () => {
    const result = buildSubmitInput(baseParams);
    expect(result['mode']).toBe('code');
  });

  it('includes prompt, model, githubRepo', () => {
    const result = buildSubmitInput(baseParams);
    expect(result['prompt']).toBe('Hello world');
    expect(result['model']).toBe('gpt-4');
    expect(result['githubRepo']).toBe('owner/repo');
  });

  it('sets autoCommit and autoInitiate to true', () => {
    const result = buildSubmitInput(baseParams);
    expect(result['autoCommit']).toBe(true);
    expect(result['autoInitiate']).toBe(true);
  });

  it('includes initialMessageId', () => {
    const result = buildSubmitInput(baseParams);
    expect(result['initialMessageId']).toBe('msg_123');
  });

  it('omits variant when empty string', () => {
    const result = buildSubmitInput({ ...baseParams, selectedVariant: '' });
    expect(result).not.toHaveProperty('variant');
  });

  it('includes variant when non-empty', () => {
    const result = buildSubmitInput({ ...baseParams, selectedVariant: 'xhigh' });
    expect(result['variant']).toBe('xhigh');
  });

  it('does not include organizationId (handled by caller)', () => {
    const result = buildSubmitInput(baseParams);
    expect(result).not.toHaveProperty('organizationId');
  });
});

describe('buildPrepareSessionInput helper', () => {
  const baseInput = {
    githubRepo: 'owner/repo',
    mode: 'code',
    model: 'gpt-4',
    prompt: 'Hello world',
  };

  it('uses personal path when organizationId is undefined', () => {
    const action = buildPrepareSessionInput(undefined, baseInput);
    expect(action.path).toBe('cloudAgentNext.prepareSession');
  });

  it('uses personal path when organizationId is null', () => {
    const action = buildPrepareSessionInput(null, baseInput);
    expect(action.path).toBe('cloudAgentNext.prepareSession');
  });

  it('uses organization path when organizationId is set', () => {
    const action = buildPrepareSessionInput('org-42', baseInput);
    expect(action.path).toBe('organizations.cloudAgentNext.prepareSession');
  });

  it('adds organizationId to payload for organization dispatch', () => {
    const action = buildPrepareSessionInput('org-99', baseInput);
    expect(action.payload).toStrictEqual({ ...baseInput, organizationId: 'org-99' });
  });

  it('does not add organizationId to payload for personal dispatch', () => {
    const action = buildPrepareSessionInput(undefined, baseInput);
    expect(action.payload).toStrictEqual(baseInput);
    expect(action.payload).not.toHaveProperty('organizationId');
  });

  it('does not mutate the original baseInput', () => {
    const copy = { ...baseInput };
    buildPrepareSessionInput('org-1', baseInput);
    expect(baseInput).toStrictEqual(copy);
  });
});

describe('submitBlockedReason helper', () => {
  const base = {
    hasModels: true,
    integrationInstalled: true,
    isCloudTarget: true,
    isModelsLoading: false,
    repoCount: 1,
    repoStatus: 'ready' as const,
    selectedRepo: 'org/repo',
  };

  it('returns null when the cloud form is submittable', () => {
    expect(submitBlockedReason(base)).toBeNull();
  });

  it('reports the blocker without waiting for a prompt', () => {
    // The disabled Start button states its reason from the first render (A1).
    expect(submitBlockedReason({ ...base, integrationInstalled: false })).toBe('connect-github');
  });

  it('stays silent for a CLI target, which needs no repo or model', () => {
    expect(
      submitBlockedReason({
        ...base,
        hasModels: false,
        integrationInstalled: false,
        isCloudTarget: false,
        repoCount: 0,
        selectedRepo: '',
      })
    ).toBeNull();
  });

  it('names no blocker while the repo or model list is still loading', () => {
    // An empty list mid-load means "not yet", not "none available".
    expect(
      submitBlockedReason({
        ...base,
        hasModels: false,
        isModelsLoading: true,
        repoCount: 0,
        repoStatus: 'loading',
        selectedRepo: '',
      })
    ).toBeNull();
    expect(submitBlockedReason({ ...base, isModelsLoading: true })).toBeNull();
  });

  it('reports repos-unavailable when the repository query failed', () => {
    expect(
      submitBlockedReason({ ...base, repoCount: 0, repoStatus: 'error', selectedRepo: '' })
    ).toBe('repos-unavailable');
  });

  it('reports connect-github before anything else', () => {
    expect(
      submitBlockedReason({ ...base, integrationInstalled: false, repoCount: 0, selectedRepo: '' })
    ).toBe('connect-github');
  });

  it('reports no-repos when the integration is installed but empty', () => {
    expect(submitBlockedReason({ ...base, repoCount: 0, selectedRepo: '' })).toBe('no-repos');
  });

  it('reports no-models when models failed to load', () => {
    expect(submitBlockedReason({ ...base, hasModels: false })).toBe('no-models');
  });

  it('reports pick-repo when repositories exist but none is chosen', () => {
    expect(submitBlockedReason({ ...base, selectedRepo: '' })).toBe('pick-repo');
  });
});

describe('repository search index helpers', () => {
  const repos = [
    { fullName: 'Alpha/First-Repo', id: 1, name: 'First-Repo', private: false },
    { fullName: 'Beta/Second', id: 2, name: 'second-name', private: true },
  ];

  it('returns every repository when the trimmed query is empty', () => {
    const indexed = indexRepositories(repos);
    expect(filterIndexedRepositories(indexed, '').map(repo => repo.id)).toStrictEqual([1, 2]);
    expect(filterIndexedRepositories(indexed, '   ').map(repo => repo.id)).toStrictEqual([1, 2]);
  });

  it('matches fullName and name case-insensitively after trimming', () => {
    const indexed = indexRepositories(repos);
    expect(filterIndexedRepositories(indexed, '  alpha/  ').map(repo => repo.id)).toStrictEqual([
      1,
    ]);
    expect(filterIndexedRepositories(indexed, 'SECOND-NAME').map(repo => repo.id)).toStrictEqual([
      2,
    ]);
  });

  it('returns an empty list when nothing matches', () => {
    const indexed = indexRepositories(repos);
    expect(filterIndexedRepositories(indexed, 'missing')).toStrictEqual([]);
  });

  it('does not lowercase repository fields on each filter call', () => {
    const manyRepos = Array.from({ length: 100 }, (_unused, index) => ({
      fullName: `Owner/Repo-${index}`,
      id: index + 1,
      name: `Repo-${index}`,
      private: false,
    }));
    const indexed = indexRepositories(manyRepos);
    const lowerSpy = vi.spyOn(String.prototype, 'toLowerCase');
    try {
      const matches = filterIndexedRepositories(indexed, 'REPO-42');
      expect(matches.map(repo => repo.id)).toStrictEqual([43]);
      expect(lowerSpy.mock.contexts).toStrictEqual(['REPO-42']);
    } finally {
      lowerSpy.mockRestore();
    }
  });
});
