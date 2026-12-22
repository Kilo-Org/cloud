import { describe, expect, it } from 'vitest';
import {
  BUILTIN_AGENT_MODES as SHARED_BUILTIN_AGENT_MODES,
  CLOUD_AGENT_MODES,
  DIRECT_CLOUD_AGENT_MODES,
  INTERNAL_CLOUD_AGENT_MODES,
  LEGACY_AGENT_MODE_ALIASES,
  normalizeLegacyAgentMode,
} from '@kilocode/app-shared/agent-profile';
import {
  AgentModes,
  BUILTIN_AGENT_MODES,
  InternalAgentModes,
  isBuiltinMode,
  isModeAvailableForRuntimeAgents,
  validateModeForRuntimeAgents,
} from './agent-modes';

describe('shared agent mode parity', () => {
  it('keeps accepted modes aligned with @kilocode/app-shared', () => {
    expect([...AgentModes]).toEqual([...CLOUD_AGENT_MODES]);
  });

  it('keeps the direct non-custom mode tuple aligned with @kilocode/app-shared', () => {
    expect([...CLOUD_AGENT_MODES]).toEqual([...DIRECT_CLOUD_AGENT_MODES, 'custom']);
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

  it('keeps every legacy alias in the accepted modes and mapped to a built-in mode', () => {
    expect(LEGACY_AGENT_MODE_ALIASES).toEqual({ build: 'code', architect: 'plan' });
    for (const [alias, target] of Object.entries(LEGACY_AGENT_MODE_ALIASES)) {
      expect(DIRECT_CLOUD_AGENT_MODES).toContain(alias);
      expect(SHARED_BUILTIN_AGENT_MODES).toContain(target);
      expect(normalizeLegacyAgentMode(alias)).toBe(target);
    }
    expect(normalizeLegacyAgentMode('build')).toBe('code');
    expect(normalizeLegacyAgentMode('architect')).toBe('plan');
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
