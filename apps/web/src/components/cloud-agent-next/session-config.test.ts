import { describe, it, expect } from '@jest/globals';
import type { SessionConfig as CloudAgentSessionConfig } from '@kilocode/cloud-agent-sdk';
import { BUILTIN_AGENT_MODES, LEGACY_AGENT_MODE_ALIASES } from '@kilocode/app-shared/agent-profile';
import {
  dedupeCustomModeOptions,
  ensureSelectedCustomOption,
  filterSessionCustomModeOptions,
  isBuiltinAgentMode,
  isValidSessionConfig,
  modeControlValue,
  needsResumeConfiguration,
  normalizeAlias,
  resolveSendSelection,
  type CustomModeOption,
} from './session-config';
import type { SessionConfig, ResumeConfig } from './types';

describe('needsResumeConfiguration', () => {
  it('returns false when no session is loaded', () => {
    expect(
      needsResumeConfiguration({
        currentDbSessionId: null,
        resumeConfig: null,
        persistedResumeConfig: null,
        sessionConfig: null,
      })
    ).toBe(false);
  });

  it('returns false when resumeConfig is provided', () => {
    const resumeConfig: ResumeConfig = {
      mode: 'code',
      model: 'anthropic/claude-3-5-sonnet',
    };

    expect(
      needsResumeConfiguration({
        currentDbSessionId: 'abc-123',
        resumeConfig,
        persistedResumeConfig: null,
        sessionConfig: null,
      })
    ).toBe(false);
  });

  it('returns false when persistedResumeConfig is provided', () => {
    const persistedResumeConfig: ResumeConfig = {
      mode: 'code',
      model: 'anthropic/claude-3-5-sonnet',
    };

    expect(
      needsResumeConfiguration({
        currentDbSessionId: 'abc-123',
        resumeConfig: null,
        persistedResumeConfig,
        sessionConfig: null,
      })
    ).toBe(false);
  });

  it('returns true for CLI session without valid config', () => {
    const invalidConfig: SessionConfig = {
      mode: 'code',
      model: '', // Empty model is invalid
      repository: '',
      sessionId: '',
    };

    expect(
      needsResumeConfiguration({
        currentDbSessionId: 'abc-123',
        resumeConfig: null,
        persistedResumeConfig: null,
        sessionConfig: invalidConfig,
      })
    ).toBe(true);
  });

  it('returns false for web session with valid config', () => {
    const validConfig: SessionConfig = {
      mode: 'code',
      model: 'anthropic/claude-3-5-sonnet',
      repository: 'owner/repo',
      sessionId: 'agent_xyz',
    };

    expect(
      needsResumeConfiguration({
        currentDbSessionId: 'abc-123',
        resumeConfig: null,
        persistedResumeConfig: null,
        sessionConfig: validConfig,
      })
    ).toBe(false);
  });

  it('returns true for legacy web session with invalid config (empty model)', () => {
    const invalidConfig: SessionConfig = {
      mode: 'code',
      model: '', // Legacy sessions may have empty model
      repository: '',
      sessionId: '',
    };

    expect(
      needsResumeConfiguration({
        currentDbSessionId: 'abc-123',
        resumeConfig: null,
        persistedResumeConfig: null,
        sessionConfig: invalidConfig,
      })
    ).toBe(true);
  });

  it('returns true when sessionConfig is null', () => {
    expect(
      needsResumeConfiguration({
        currentDbSessionId: 'abc-123',
        resumeConfig: null,
        persistedResumeConfig: null,
        sessionConfig: null,
      })
    ).toBe(true);
  });

  it('returns true for session with empty mode', () => {
    const invalidConfig: SessionConfig = {
      mode: '', // Empty mode is invalid, even after alias normalization
      model: 'anthropic/claude-3-5-sonnet',
      repository: 'owner/repo',
      sessionId: 'abc-123',
    };

    expect(
      needsResumeConfiguration({
        currentDbSessionId: 'abc-123',
        resumeConfig: null,
        persistedResumeConfig: null,
        sessionConfig: invalidConfig,
      })
    ).toBe(true);
  });

  it('returns false for session with a custom mode and a model', () => {
    const customConfig: SessionConfig = {
      mode: 'my-agent',
      model: 'anthropic/claude-3-5-sonnet',
      repository: 'owner/repo',
      sessionId: 'abc-123',
    };

    expect(
      needsResumeConfiguration({
        currentDbSessionId: 'abc-123',
        resumeConfig: null,
        persistedResumeConfig: null,
        sessionConfig: customConfig,
      })
    ).toBe(false);
  });

  it('prioritizes resumeConfig over invalid sessionConfig', () => {
    const resumeConfig: ResumeConfig = {
      mode: 'code',
      model: 'anthropic/claude-3-5-sonnet',
    };

    const invalidConfig: SessionConfig = {
      mode: 'code',
      model: '', // Invalid
      repository: '',
      sessionId: '',
    };

    expect(
      needsResumeConfiguration({
        currentDbSessionId: 'abc-123',
        resumeConfig,
        persistedResumeConfig: null,
        sessionConfig: invalidConfig,
      })
    ).toBe(false);
  });

  it('prioritizes persistedResumeConfig over invalid sessionConfig', () => {
    const persistedResumeConfig: ResumeConfig = {
      mode: 'code',
      model: 'anthropic/claude-3-5-sonnet',
    };

    const invalidConfig: SessionConfig = {
      mode: 'code',
      model: '', // Invalid
      repository: '',
      sessionId: '',
    };

    expect(
      needsResumeConfiguration({
        currentDbSessionId: 'abc-123',
        resumeConfig: null,
        persistedResumeConfig,
        sessionConfig: invalidConfig,
      })
    ).toBe(false);
  });
});

describe('normalizeAlias', () => {
  it('keeps a custom runtimeState mode unchanged', () => {
    expect(normalizeAlias('my-agent')).toBe('my-agent');
  });

  it('maps build to code', () => {
    expect(normalizeAlias('build')).toBe('code');
  });

  it('maps architect to plan', () => {
    expect(normalizeAlias('architect')).toBe('plan');
  });

  it.each([...BUILTIN_AGENT_MODES])('keeps built-in %s', mode => {
    expect(normalizeAlias(mode)).toBe(mode);
  });

  it.each(Object.entries(LEGACY_AGENT_MODE_ALIASES))(
    'normalizes shared legacy alias %s to %s',
    (alias, target) => {
      expect(normalizeAlias(alias)).toBe(target);
    }
  );

  it('shares built-in membership with the canonical mode list', () => {
    for (const mode of BUILTIN_AGENT_MODES) {
      expect(isBuiltinAgentMode(mode)).toBe(true);
    }
    expect(isBuiltinAgentMode('build')).toBe(false);
    expect(isBuiltinAgentMode('architect')).toBe(false);
  });

  it.each([null, undefined, ''])('stays empty for %s', mode => {
    expect(normalizeAlias(mode)).toBe('');
  });
});

describe('modeControlValue', () => {
  it('returns undefined for an empty control value', () => {
    expect(modeControlValue('')).toBeUndefined();
  });

  it('returns undefined for null and undefined', () => {
    expect(modeControlValue(null)).toBeUndefined();
    expect(modeControlValue(undefined)).toBeUndefined();
  });

  it('returns a custom slug unchanged', () => {
    expect(modeControlValue('my-agent')).toBe('my-agent');
  });

  it('maps build to code', () => {
    expect(modeControlValue('build')).toBe('code');
  });
});

describe('isValidSessionConfig', () => {
  it('accepts a custom slug with a model', () => {
    const config: SessionConfig = {
      mode: 'my-agent',
      model: 'anthropic/claude-3-5-sonnet',
      repository: 'owner/repo',
      sessionId: 'abc-123',
    };
    expect(isValidSessionConfig(config)).toBe(true);
  });

  it('accepts an aliased mode with a model', () => {
    const config: SessionConfig = {
      mode: 'build',
      model: 'anthropic/claude-3-5-sonnet',
      repository: 'owner/repo',
      sessionId: 'abc-123',
    };
    expect(isValidSessionConfig(config)).toBe(true);
  });

  it('rejects an empty mode', () => {
    const config: SessionConfig = {
      mode: '',
      model: 'anthropic/claude-3-5-sonnet',
      repository: 'owner/repo',
      sessionId: 'abc-123',
    };
    expect(isValidSessionConfig(config)).toBe(false);
  });

  it('rejects a null config', () => {
    expect(isValidSessionConfig(null)).toBe(false);
  });
});

describe('ensureSelectedCustomOption', () => {
  it('appends a missing custom slug once', () => {
    expect(ensureSelectedCustomOption([], 'my-agent')).toEqual([
      { value: 'my-agent', label: 'my-agent', description: '' },
    ]);
  });

  it('does not append a built-in slug', () => {
    expect(ensureSelectedCustomOption([], 'code')).toEqual([]);
  });

  it('does not append an empty slug', () => {
    expect(ensureSelectedCustomOption([], '')).toEqual([]);
  });

  it('does not append an already-present slug', () => {
    const custom: CustomModeOption[] = [{ value: 'my-agent', label: 'My Agent', description: '' }];
    expect(ensureSelectedCustomOption(custom, 'my-agent')).toHaveLength(1);
  });
});

describe('dedupeCustomModeOptions', () => {
  it('drops built-in slugs and duplicates', () => {
    const options: CustomModeOption[] = [
      { value: 'code', label: 'Code', description: '' },
      { value: 'my-agent', label: 'My Agent', description: '' },
      { value: 'my-agent', label: 'Duplicate', description: '' },
    ];
    expect(dedupeCustomModeOptions(options)).toEqual([
      { value: 'my-agent', label: 'My Agent', description: '' },
    ]);
  });

  it('drops an empty slug', () => {
    const options: CustomModeOption[] = [{ value: '', label: '', description: '' }];
    expect(dedupeCustomModeOptions(options)).toEqual([]);
  });
});

describe('filterSessionCustomModeOptions', () => {
  const option = (slug: string): CustomModeOption => ({
    value: slug,
    label: slug,
    description: '',
  });

  it('excludes subagent-only, hidden, and disabled runtime agents', () => {
    const runtimeAgents: NonNullable<CloudAgentSessionConfig['runtimeAgents']> = [
      { slug: 'primary', name: 'Primary', mode: 'primary' },
      { slug: 'all', name: 'All', mode: 'all' },
      { slug: 'default', name: 'Default' },
      { slug: 'visible', name: 'Visible', hidden: false, disable: false },
      { slug: 'subagent', name: 'Subagent', mode: 'subagent' },
      { slug: 'hidden', name: 'Hidden', hidden: true },
      { slug: 'disabled', name: 'Disabled', disable: true },
    ];

    expect(
      filterSessionCustomModeOptions(
        runtimeAgents.map(agent => option(agent.slug)),
        runtimeAgents
      )
    ).toEqual(['primary', 'all', 'default', 'visible'].map(option));
    expect(runtimeAgents).toHaveLength(7);
  });

  it.each([{ mode: 'subagent' as const }, { hidden: true }, { disable: true }])(
    'does not reintroduce an excluded selected mode: %p',
    visibility => {
      const options = ensureSelectedCustomOption([option('visible')], 'excluded');

      expect(
        filterSessionCustomModeOptions(options, [
          { slug: 'excluded', name: 'Excluded', ...visibility },
        ])
      ).toEqual([option('visible')]);
    }
  );

  it('uses session visibility even when a profile contributes the same slug', () => {
    const options = dedupeCustomModeOptions([option('reviewer'), option('runtime-only')]);

    expect(
      filterSessionCustomModeOptions(options, [
        { slug: 'reviewer', name: 'Reviewer', mode: 'subagent' },
        { slug: 'runtime-only', name: 'Runtime Only', mode: 'primary' },
      ])
    ).toEqual([option('runtime-only')]);
  });

  it('preserves inherited custom modes when runtime metadata is unavailable', () => {
    const options = ensureSelectedCustomOption([], 'inherited');

    expect(filterSessionCustomModeOptions(options, undefined)).toEqual([option('inherited')]);
  });
});

describe('resolveSendSelection', () => {
  it.each(['high', undefined])(
    'uses the current picker model and variant %s instead of stale session metadata',
    variant => {
      expect(
        resolveSendSelection(
          { mode: 'code', model: 'original/model', variant: 'original-variant' },
          { model: 'current/model', variant }
        )
      ).toEqual({ mode: 'code', model: 'current/model', variant });
    }
  );

  it('falls back to session metadata when the picker has no model', () => {
    expect(
      resolveSendSelection(
        { mode: 'plan', model: 'session/model', variant: 'high' },
        { model: undefined, variant: undefined }
      )
    ).toEqual({ mode: 'plan', model: 'session/model', variant: 'high' });
  });

  it('keeps a runtime agent model pin above the current picker selection', () => {
    expect(
      resolveSendSelection(
        {
          mode: 'reviewer',
          model: 'original/model',
          variant: 'original-variant',
          runtimeAgents: [{ slug: 'reviewer', name: 'Reviewer', model: 'pinned/model' }],
        },
        { model: 'current/model', variant: 'high' }
      )
    ).toEqual({ mode: 'reviewer', model: 'pinned/model', variant: undefined });
  });

  it('returns the selected mode, model, and variant', () => {
    expect(
      resolveSendSelection({
        mode: 'plan',
        model: 'anthropic/claude-sonnet',
        variant: 'high',
      })
    ).toEqual({
      mode: 'plan',
      model: 'anthropic/claude-sonnet',
      variant: 'high',
    });
  });

  it('normalizes aliases and defaults an empty mode to code', () => {
    expect(resolveSendSelection({ mode: 'build', model: 'model-a' })).toEqual({
      mode: 'code',
      model: 'model-a',
      variant: undefined,
    });
    expect(resolveSendSelection(null)).toEqual({ mode: 'code', model: '', variant: undefined });
  });

  it('checks the runtime agent pin for the mode sent after alias normalization', () => {
    expect(
      resolveSendSelection({
        mode: 'build',
        model: 'test/saved',
        runtimeAgents: [{ slug: 'code', name: 'Code', model: 'test/pinned' }],
      })
    ).toEqual({ mode: 'code', model: 'test/pinned', variant: undefined });
  });

  it("pins the selected runtime agent's model and variant over the session selection", () => {
    expect(
      resolveSendSelection({
        mode: 'reviewer',
        model: 'session/model',
        variant: 'session-variant',
        runtimeAgents: [
          { slug: 'reviewer', name: 'Reviewer', model: ' pinned/model ', variant: ' pinned ' },
        ],
      })
    ).toEqual({ mode: 'reviewer', model: 'pinned/model', variant: 'pinned' });
  });

  it('does not apply the session variant when the pinned agent has no variant', () => {
    expect(
      resolveSendSelection({
        mode: 'reviewer',
        model: 'session/model',
        variant: 'session-variant',
        runtimeAgents: [{ slug: 'reviewer', name: 'Reviewer', model: 'pinned/model' }],
      })
    ).toEqual({ mode: 'reviewer', model: 'pinned/model', variant: undefined });
  });

  it('ignores an agent variant when the agent does not pin a model', () => {
    expect(
      resolveSendSelection({
        mode: 'reviewer',
        model: 'session/model',
        variant: 'session-variant',
        runtimeAgents: [{ slug: 'reviewer', name: 'Reviewer', variant: 'agent-variant' }],
      })
    ).toEqual({ mode: 'reviewer', model: 'session/model', variant: 'session-variant' });
  });
});
