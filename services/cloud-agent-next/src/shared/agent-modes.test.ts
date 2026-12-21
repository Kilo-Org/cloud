import { describe, expect, it } from 'vitest';
import {
  BUILTIN_AGENT_MODES as SHARED_BUILTIN_AGENT_MODES,
  CLOUD_AGENT_MODES,
  INTERNAL_CLOUD_AGENT_MODES,
} from '@kilocode/app-shared/agent-profile';
import {
  AgentModes,
  BUILTIN_AGENT_MODES,
  InternalAgentModes,
  allowsRepositoryAgentMode,
  isBuiltinMode,
  isMappedAgentMode,
  isModeAvailableForRuntimeAgents,
  needsRegisteredAgents,
  normalizeAgentMode,
  resolveRuntimeAgent,
  validateModeForRuntimeAgents,
} from './agent-modes';

describe('shared agent mode parity', () => {
  it('keeps accepted modes aligned with @kilocode/app-shared', () => {
    expect([...AgentModes]).toEqual([...CLOUD_AGENT_MODES]);
  });

  it('keeps internal modes aligned with @kilocode/app-shared', () => {
    expect([...InternalAgentModes]).toEqual([...INTERNAL_CLOUD_AGENT_MODES]);
  });

  it('keeps the wrapper built-in set aligned with the shared accepted modes', () => {
    expect([...BUILTIN_AGENT_MODES].sort()).toEqual([...CLOUD_AGENT_MODES].sort());
  });

  it('recognizes every shared picker built-in mode', () => {
    for (const mode of SHARED_BUILTIN_AGENT_MODES) expect(isBuiltinMode(mode)).toBe(true);
  });
});

describe('normalizeAgentMode', () => {
  it.each([
    ['custom', 'code'],
    ['code', 'code'],
    ['plan', 'plan'],
    ['debug', 'debug'],
    ['orchestrator', 'orchestrator'],
    ['ask', 'ask'],
    ['architect', 'architect'],
    ['build', 'build'],
    ['profile-reviewer', 'profile-reviewer'],
  ])('maps %s to %s', (mode, runtimeAgent) => {
    expect(normalizeAgentMode(mode)).toBe(runtimeAgent);
  });

  it('reports only modes with a fixed runtime agent', () => {
    const mapped = AgentModes.filter(mode => isMappedAgentMode(mode));
    expect(mapped.sort()).toEqual(['custom']);
  });
});

describe('needsRegisteredAgents', () => {
  it.each([
    ['architect', true],
    ['build', false],
    ['custom', false],
    ['code', false],
  ])('needs the catalog for %s: %s', (mode, expected) => {
    expect(needsRegisteredAgents(mode)).toBe(expected);
  });
});

describe('resolveRuntimeAgent', () => {
  it('keeps a registered architect agent', () => {
    expect(resolveRuntimeAgent('architect', new Set(['code', 'plan', 'architect']))).toBe(
      'architect'
    );
  });

  it('falls back to plan when the runtime registers no architect agent', () => {
    expect(resolveRuntimeAgent('architect', new Set(['code', 'plan']))).toBe('plan');
  });

  it('preserves architect when the catalog could not be read', () => {
    expect(resolveRuntimeAgent('architect', undefined)).toBe('architect');
  });

  it.each([
    ['build', 'build'],
    ['custom', 'code'],
    ['code', 'code'],
    ['profile-reviewer', 'profile-reviewer'],
  ])('selects %s as %s regardless of the catalog', (mode, runtimeAgent) => {
    expect(resolveRuntimeAgent(mode, new Set(['code', 'plan', 'architect']))).toBe(runtimeAgent);
    expect(resolveRuntimeAgent(mode, new Set())).toBe(runtimeAgent);
  });
});

describe('allowsRepositoryAgentMode', () => {
  it.each(['webhook', 'scheduled'])(
    'allows a matching Worker-owned %s origin',
    createdOnPlatform => {
      expect(
        allowsRepositoryAgentMode({ createdOnPlatform, billingOrigin: createdOnPlatform })
      ).toBe(true);
    }
  );

  it.each([
    { createdOnPlatform: 'webhook', billingOrigin: 'cloud-agent' },
    { createdOnPlatform: 'scheduled', billingOrigin: 'cloud-agent' },
    { createdOnPlatform: 'webhook', billingOrigin: undefined },
    { createdOnPlatform: 'cloud-agent-web', billingOrigin: 'cloud-agent-web' },
    { createdOnPlatform: undefined, billingOrigin: undefined },
  ])('does not allow %j', identity => {
    expect(allowsRepositoryAgentMode(identity)).toBe(false);
  });
});

describe('mode availability and validation', () => {
  const runtimeAgents = [{ slug: 'reviewer' }];

  it('recognizes built-in and runtime agent modes', () => {
    expect(isBuiltinMode('code')).toBe(true);
    expect(isBuiltinMode('reviewer')).toBe(false);
    expect(isModeAvailableForRuntimeAgents('code', undefined)).toBe(true);
    expect(isModeAvailableForRuntimeAgents('reviewer', runtimeAgents)).toBe(true);
    expect(isModeAvailableForRuntimeAgents('reviewer', undefined)).toBe(false);
    expect(isModeAvailableForRuntimeAgents('missing', runtimeAgents)).toBe(false);
  });

  it('reports the session and payload error messages', () => {
    expect(validateModeForRuntimeAgents('missing', runtimeAgents)).toBe(
      'Mode "missing" is not a built-in and does not match any runtimeAgents on this session'
    );
    expect(validateModeForRuntimeAgents('missing', runtimeAgents, { scope: 'payload' })).toBe(
      'Mode "missing" is not a built-in slug and does not match any runtimeAgents[].slug in this payload'
    );
    expect(validateModeForRuntimeAgents('reviewer', runtimeAgents)).toBeNull();
    expect(validateModeForRuntimeAgents('missing', [], { allowRepositoryAgent: true })).toBeNull();
  });
});
