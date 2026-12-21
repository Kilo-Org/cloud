import { describe, expect, it } from 'vitest';

import {
  BUILTIN_AGENT_MODES,
  customModeOptionsFromProfileAgents,
  customModeOptionsFromRuntimeAgents,
  dedupeCustomModeOptions,
  ensureSelectedCustomOption,
  isBuiltinAgentMode,
  lockedModelOption,
  type ModeOption,
  normalizeAgentMode,
  resolvePinnedAgentModel,
  resolveSessionRoleView,
  visibleProfileAgents,
} from '@/components/agents/mode-normalize';

describe('normalizeAgentMode', () => {
  it('aliases build to code and architect to plan', () => {
    expect(normalizeAgentMode('build')).toBe('code');
    expect(normalizeAgentMode('architect')).toBe('plan');
  });

  it.each([...BUILTIN_AGENT_MODES])('keeps built-in %s', mode => {
    expect(normalizeAgentMode(mode)).toBe(mode);
  });

  it('uses the shared built-in mode list and rejects legacy aliases', () => {
    expect([...BUILTIN_AGENT_MODES]).toEqual(['code', 'plan', 'debug', 'orchestrator', 'ask']);
    expect(isBuiltinAgentMode('ask')).toBe(true);
    expect(isBuiltinAgentMode('build') || isBuiltinAgentMode('architect')).toBe(false);
  });

  it('keeps an unknown custom slug', () => {
    expect(normalizeAgentMode('reviewer')).toBe('reviewer');
  });

  it.each([null, undefined, ''])('maps %s to code', mode => {
    expect(normalizeAgentMode(mode)).toBe('code');
  });
});

describe('dedupeCustomModeOptions', () => {
  it('drops a built-in collision', () => {
    const custom: ModeOption[] = [
      { value: 'code', label: 'My Code', description: '' },
      { value: 'reviewer', label: 'Reviewer', description: '' },
    ];
    expect(dedupeCustomModeOptions(custom)).toEqual([
      { value: 'reviewer', label: 'Reviewer', description: '' },
    ]);
  });

  it('keeps non-built-in options unchanged', () => {
    const custom: ModeOption[] = [
      { value: 'reviewer', label: 'Reviewer', description: 'Review the change' },
    ];
    expect(dedupeCustomModeOptions(custom)).toEqual(custom);
  });
});

describe('visibleProfileAgents', () => {
  const base = {
    slug: 's',
    name: 'S',
    config: {},
  };

  it('keeps visible agents in input order and drops the rest', () => {
    const custom = { ...base, slug: 'reviewer', name: 'Reviewer', config: { description: 'd' } };
    const agents = [
      { ...base, config: { disable: true } },
      custom,
      { ...base, slug: 'h', name: 'H', config: { hidden: true } },
      { ...base, slug: 'sub', name: 'Sub', config: { mode: 'subagent' } },
      base,
    ];

    expect(visibleProfileAgents(agents)).toEqual([custom, base]);
  });

  it('drops a disabled agent', () => {
    const agent = { ...base, config: { disable: true } };
    expect(visibleProfileAgents([agent])).toHaveLength(0);
  });

  it('drops a hidden agent', () => {
    const agent = { ...base, config: { hidden: true } };
    expect(visibleProfileAgents([agent])).toHaveLength(0);
  });

  it('drops a subagent', () => {
    const agent = { ...base, config: { mode: 'subagent' } };
    expect(visibleProfileAgents([agent])).toHaveLength(0);
  });

  it('drops a stored agent whose id belongs to the CLI', () => {
    const agents = [
      { ...base, slug: 'explore', name: 'Explore', config: {} },
      { ...base, slug: 'title', name: 'Title', config: { mode: 'primary' } },
      { ...base, slug: 'reviewer', name: 'Reviewer', config: {} },
    ];
    expect(visibleProfileAgents(agents).map(a => a.slug)).toEqual(['reviewer']);
  });
});

describe('customModeOptionsFromProfileAgents', () => {
  it('maps slug, name, and description', () => {
    const agents = [
      { slug: 'reviewer', name: 'Reviewer', config: { description: 'Review the change' } },
    ];
    expect(customModeOptionsFromProfileAgents(agents)).toEqual([
      { value: 'reviewer', label: 'Reviewer', description: 'Review the change' },
    ]);
  });

  it('falls back to an empty description', () => {
    const agents = [{ slug: 'reviewer', name: 'Reviewer', config: {} }];
    expect(customModeOptionsFromProfileAgents(agents)).toEqual([
      { value: 'reviewer', label: 'Reviewer', description: '' },
    ]);
  });
});

describe('customModeOptionsFromRuntimeAgents', () => {
  it('maps slug and name with an empty description', () => {
    const runtimeAgents = [{ slug: 'reviewer', name: 'Reviewer' }];
    expect(customModeOptionsFromRuntimeAgents(runtimeAgents)).toEqual([
      { value: 'reviewer', label: 'Reviewer', description: '' },
    ]);
  });

  it('returns empty for a missing list', () => {
    expect(customModeOptionsFromRuntimeAgents(undefined)).toEqual([]);
  });

  it('returns empty for an empty list', () => {
    expect(customModeOptionsFromRuntimeAgents([])).toEqual([]);
  });
});

describe('ensureSelectedCustomOption', () => {
  it('appends the selected unknown slug once, with no label', () => {
    const custom: ModeOption[] = [];
    expect(ensureSelectedCustomOption(custom, 'reviewer')).toEqual([
      { value: 'reviewer', label: '', description: '' },
    ]);
  });

  it('does not append a built-in slug', () => {
    expect(ensureSelectedCustomOption([], 'code')).toEqual([]);
  });

  it('does not append an already-present slug', () => {
    const custom: ModeOption[] = [{ value: 'reviewer', label: 'Reviewer', description: '' }];
    expect(ensureSelectedCustomOption(custom, 'reviewer')).toHaveLength(1);
  });
});

describe('resolvePinnedAgentModel', () => {
  it('returns model and variant from a profile agent pin', () => {
    const profileAgents = [
      {
        slug: 'locked-bot',
        name: 'Locked Bot',
        config: { model: 'gpt-5', variant: 'fast' },
      },
    ];
    expect(resolvePinnedAgentModel({ slug: 'locked-bot', profileAgents })).toEqual({
      model: 'gpt-5',
      variant: 'fast',
      agentName: 'Locked Bot',
    });
  });

  it('omits variant when the agent pins no model', () => {
    const profileAgents = [{ slug: 'plain', name: 'Plain', config: { variant: 'fast' } }];
    expect(resolvePinnedAgentModel({ slug: 'plain', profileAgents })).toEqual({
      agentName: 'Plain',
    });
  });

  it('reads model and variant from runtimeAgents', () => {
    const runtimeAgents = [
      { slug: 'locked-bot', name: 'Locked Bot', model: 'gpt-5', variant: 'fast' },
    ];
    expect(resolvePinnedAgentModel({ slug: 'locked-bot', runtimeAgents })).toEqual({
      model: 'gpt-5',
      variant: 'fast',
      agentName: 'Locked Bot',
    });
  });

  it('returns empty when no agent matches', () => {
    expect(
      resolvePinnedAgentModel({ slug: 'missing', profileAgents: [], runtimeAgents: [] })
    ).toEqual({});
  });
});

describe('resolveSessionRoleView', () => {
  const profileAgents = [
    {
      slug: 'reviewer',
      name: 'Profile Reviewer',
      config: { description: 'Review the change', model: 'profile-model', variant: 'fast' },
    },
  ];

  it('merges a remote session profile agents with its runtime agents', () => {
    const runtimeAgents = [{ slug: 'deployer', name: 'Deployer' }];
    const view = resolveSessionRoleView({
      sessionType: 'remote',
      runtimeAgents,
      profileAgents,
      selectedMode: 'code',
    });

    expect(view.customOptions).toEqual([
      { value: 'reviewer', label: 'Profile Reviewer', description: 'Review the change' },
      { value: 'deployer', label: 'Deployer', description: '' },
    ]);
  });

  it('shows a remote profile role even when the runtime agents are absent', () => {
    const view = resolveSessionRoleView({
      sessionType: 'remote',
      runtimeAgents: undefined,
      profileAgents,
      selectedMode: 'code',
    });

    expect(view.customOptions).toEqual([
      { value: 'reviewer', label: 'Profile Reviewer', description: 'Review the change' },
    ]);
  });

  it('keeps a profile label when a runtime agent shares its slug', () => {
    const view = resolveSessionRoleView({
      sessionType: 'remote',
      runtimeAgents: [{ slug: 'reviewer', name: 'Runtime Reviewer' }],
      profileAgents,
      selectedMode: 'code',
    });

    expect(view.customOptions).toEqual([
      { value: 'reviewer', label: 'Profile Reviewer', description: 'Review the change' },
    ]);
  });

  it.each(['cloud-agent', 'read-only'] as const)(
    'uses only runtime agents for a %s session',
    sessionType => {
      const view = resolveSessionRoleView({
        sessionType,
        runtimeAgents: [{ slug: 'deployer', name: 'Deployer' }],
        profileAgents,
        selectedMode: 'code',
      });

      expect(view.customOptions).toEqual([
        { value: 'deployer', label: 'Deployer', description: '' },
      ]);
    }
  );

  it('pins a cloud-agent model from runtimeAgents even when the profile agent pins another', () => {
    const view = resolveSessionRoleView({
      sessionType: 'cloud-agent',
      runtimeAgents: [
        { slug: 'reviewer', name: 'Runtime Reviewer', model: 'runtime-model', variant: 'slow' },
      ],
      profileAgents,
      selectedMode: 'reviewer',
    });

    expect(view.pinned).toEqual({
      model: 'runtime-model',
      variant: 'slow',
      agentName: 'Runtime Reviewer',
    });
  });

  it('does not pin from a remote profile agent when the runtime agent pins none', () => {
    const view = resolveSessionRoleView({
      sessionType: 'remote',
      runtimeAgents: [{ slug: 'reviewer', name: 'Runtime Reviewer' }],
      profileAgents,
      selectedMode: 'reviewer',
    });

    expect(view.pinned).toEqual({ agentName: 'Runtime Reviewer' });
  });

  it('pins a remote model from runtimeAgents even when the profile agent pins another', () => {
    const view = resolveSessionRoleView({
      sessionType: 'remote',
      runtimeAgents: [
        { slug: 'reviewer', name: 'Runtime Reviewer', model: 'runtime-model', variant: 'slow' },
      ],
      profileAgents,
      selectedMode: 'reviewer',
    });

    expect(view.pinned).toEqual({
      model: 'runtime-model',
      variant: 'slow',
      agentName: 'Runtime Reviewer',
    });
  });

  it('appends a selected remote profile slug that is not otherwise listed', () => {
    const view = resolveSessionRoleView({
      sessionType: 'remote',
      runtimeAgents: undefined,
      profileAgents: [],
      selectedMode: 'inherited',
    });

    expect(view.customOptions).toEqual([{ value: 'inherited', label: '', description: '' }]);
  });
});

describe('lockedModelOption', () => {
  it('builds a SessionModelOption-compatible object with a variant', () => {
    expect(lockedModelOption({ model: 'gpt-5', variant: 'fast' })).toEqual({
      id: 'gpt-5',
      name: 'gpt-5',
      displayId: 'gpt-5',
      variants: ['fast'],
      isPreferred: false,
      showGatewayMetadata: true,
    });
  });

  it('builds an option with no variants when no variant is pinned', () => {
    expect(lockedModelOption({ model: 'gpt-5' })).toEqual({
      id: 'gpt-5',
      name: 'gpt-5',
      displayId: 'gpt-5',
      variants: [],
      isPreferred: false,
      showGatewayMetadata: true,
    });
  });
});
