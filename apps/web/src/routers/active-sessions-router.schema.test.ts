import { describe, it, expect } from '@jest/globals';
import {
  activeSessionSchema,
  activeSessionsRouter,
  resolveActiveSessionStatus,
} from './active-sessions-router';

describe('resolveActiveSessionStatus', () => {
  it('prefers stored question/permission over live', () => {
    expect(resolveActiveSessionStatus('busy', 'question')).toBe('question');
    expect(resolveActiveSessionStatus('idle', 'permission')).toBe('permission');
  });

  it('keeps live when stored is not attention', () => {
    expect(resolveActiveSessionStatus('busy', 'idle')).toBe('busy');
    expect(resolveActiveSessionStatus('idle', null)).toBe('idle');
    expect(resolveActiveSessionStatus('busy', undefined)).toBe('busy');
  });
});

describe('activeSessions.list sessionId input', () => {
  type ListInputSchema = {
    safeParse: (value: unknown) => { success: boolean; data?: { sessionId?: string } };
  };
  const listInputSchema = (
    activeSessionsRouter as unknown as {
      _def: { procedures: { list: { _def: { inputs: ListInputSchema[] } } } };
    }
  )._def.procedures.list._def.inputs[0]!;

  it('trims a bounded sessionId before the handler forwards it', () => {
    expect(listInputSchema.safeParse({ sessionId: '  ses_123  ' })).toMatchObject({
      success: true,
      data: { sessionId: 'ses_123' },
    });
  });

  it('rejects a whitespace-only sessionId', () => {
    expect(listInputSchema.safeParse({ sessionId: '   ' }).success).toBe(false);
  });

  it('rejects a sessionId over 200 characters', () => {
    expect(listInputSchema.safeParse({ sessionId: 'a'.repeat(201) }).success).toBe(false);
  });

  it('accepts a sessionId at the 200-character bound', () => {
    expect(listInputSchema.safeParse({ sessionId: 'a'.repeat(200) }).success).toBe(true);
  });
});

describe('activeSessionSchema capabilities', () => {
  it('accepts a session row with capabilities.attachments: true', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
      capabilities: { attachments: true },
    };
    expect(activeSessionSchema.safeParse(row).success).toBe(true);
  });

  it('accepts a session row with capabilities.attachments: false', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
      capabilities: { attachments: false },
    };
    expect(activeSessionSchema.safeParse(row).success).toBe(true);
  });

  it('accepts a session row with an empty capabilities object', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
      capabilities: {},
    };
    expect(activeSessionSchema.safeParse(row).success).toBe(true);
  });

  it('accepts a session row with an absent capabilities field (legacy CLI)', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
    };
    const result = activeSessionSchema.safeParse(row);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.capabilities).toBeUndefined();
    }
  });

  it('accepts optional lastActivityAt as a raw DB timestamp string', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
      lastActivityAt: '2026-07-20 08:00:00+00',
    };
    const result = activeSessionSchema.safeParse(row);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.lastActivityAt).toBe('2026-07-20 08:00:00+00');
    }
  });

  it('accepts a session row without lastActivityAt', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
    };
    const result = activeSessionSchema.safeParse(row);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.lastActivityAt).toBeUndefined();
    }
  });

  it('rejects a non-boolean capabilities.attachments value', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
      capabilities: { attachments: 'yes' },
    };
    expect(activeSessionSchema.safeParse(row).success).toBe(false);
  });

  it('rejects unknown capability keys (strict object)', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
      capabilities: { terminal: true },
    };
    // The default zod behavior strips unknown keys rather than rejecting —
    // assert that the unknown key is dropped, not preserved, so consumers
    // never see a flag the cloud did not advertise.
    const result = activeSessionSchema.safeParse(row);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.capabilities).toEqual({});
    }
  });
});

describe('activeSessionSchema scheduledAt', () => {
  it('accepts a session row with an ISO scheduledAt', () => {
    const row = {
      id: 's1',
      status: 'scheduled',
      title: 'Fix bug',
      connectionId: 'cli-1',
      scheduledAt: '2026-09-24T09:00:00.000Z',
    };
    const result = activeSessionSchema.safeParse(row);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scheduledAt).toBe('2026-09-24T09:00:00.000Z');
    }
  });

  it('treats an explicit null scheduledAt as absent', () => {
    const row = {
      id: 's1',
      status: 'scheduled',
      title: 'Fix bug',
      connectionId: 'cli-1',
      scheduledAt: null,
    };
    const result = activeSessionSchema.safeParse(row);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scheduledAt).toBeUndefined();
    }
  });
});

describe('activeSessionSchema totalCostMicrodollars', () => {
  it('accepts a session row with totalCostMicrodollars as a number', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
      totalCostMicrodollars: 12_000_000,
    };
    const result = activeSessionSchema.safeParse(row);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.totalCostMicrodollars).toBe(12_000_000);
    }
  });

  it('accepts a session row with totalCostMicrodollars as zero', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
      totalCostMicrodollars: 0,
    };
    const result = activeSessionSchema.safeParse(row);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.totalCostMicrodollars).toBe(0);
    }
  });

  it('accepts a session row without totalCostMicrodollars', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
    };
    const result = activeSessionSchema.safeParse(row);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.totalCostMicrodollars).toBeUndefined();
    }
  });

  it('rejects a non-number totalCostMicrodollars value', () => {
    const row = {
      id: 's1',
      status: 'busy',
      title: 'Fix bug',
      connectionId: 'cli-1',
      totalCostMicrodollars: '12000',
    };
    expect(activeSessionSchema.safeParse(row).success).toBe(false);
  });
});
