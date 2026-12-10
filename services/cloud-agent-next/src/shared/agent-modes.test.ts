import { describe, expect, it } from 'vitest';
import { AgentModes, isMappedAgentMode, normalizeAgentMode } from './agent-modes';

describe('normalizeAgentMode', () => {
  it.each([
    ['build', 'code'],
    ['architect', 'plan'],
    ['custom', 'code'],
    ['code', 'code'],
    ['plan', 'plan'],
    ['debug', 'debug'],
    ['orchestrator', 'orchestrator'],
    ['ask', 'ask'],
    ['profile-reviewer', 'profile-reviewer'],
  ])('maps %s to %s', (mode, runtimeAgent) => {
    expect(normalizeAgentMode(mode)).toBe(runtimeAgent);
  });

  it('reports only modes that dispatch under a different id', () => {
    const mapped = AgentModes.filter(mode => isMappedAgentMode(mode));
    expect(mapped.sort()).toEqual(['architect', 'build', 'custom']);
  });
});
