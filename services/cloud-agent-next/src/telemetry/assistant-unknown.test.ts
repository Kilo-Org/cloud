import { describe, expect, it } from 'vitest';
import { assistantUnknownSubtypeRecord } from './assistant-unknown.js';

describe('assistantUnknownSubtypeRecord', () => {
  it('carries the closed subtype, cohort and ownership without an identifier', () => {
    const record = assistantUnknownSubtypeRecord({
      affectedTurns: 2,
      subtype: 'provider.no-route',
      role: 'initial',
      origin: 'code-review',
      providerOwnership: 'managed',
      now: new Date('2026-12-10T12:00:00Z'),
    });

    expect(record).toEqual({
      message: 'Cloud Agent assistant unknown subtype',
      level: 'warn',
      time: '2026-12-10T12:00:00.000Z',
      logTag: 'cloud_agent_assistant_unknown_subtype',
      subtype: 'provider.no-route',
      role: 'initial',
      origin: 'code-review',
      providerOwnership: 'managed',
      affectedTurns: 2,
    });
  });

  it('reports a mixed batch and unknown ownership', () => {
    const record = assistantUnknownSubtypeRecord({
      affectedTurns: 3,
      subtype: 'other',
      role: 'mixed',
      origin: 'other',
      providerOwnership: 'unknown',
      now: new Date('2026-12-10T12:00:00Z'),
    });

    expect(record).toMatchObject({
      subtype: 'other',
      role: 'mixed',
      origin: 'other',
      providerOwnership: 'unknown',
      affectedTurns: 3,
    });
  });
});
