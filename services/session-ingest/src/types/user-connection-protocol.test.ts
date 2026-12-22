import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_GIT_BRANCH_LENGTH } from '@kilocode/session-ingest-contracts';
import { describe, it, expect } from 'vitest';
import {
  CLIOutboundMessageSchema,
  CLIInboundMessageSchema,
  WebOutboundMessageSchema,
  WebInboundMessageSchema,
  SessionEventPayloadSchema,
  MAX_HEARTBEAT_GIT_BRANCH_LENGTH,
  MAX_HEARTBEAT_GIT_URL_LENGTH,
  MAX_HEARTBEAT_PARENT_SESSION_ID_LENGTH,
  MAX_HEARTBEAT_SESSION_ID_LENGTH,
  MAX_HEARTBEAT_SESSIONS,
  MAX_HEARTBEAT_SCHEDULED_AT_LENGTH,
  MAX_HEARTBEAT_STATUS_LENGTH,
  MAX_HEARTBEAT_TITLE_LENGTH,
  heartbeatSessionCount,
} from './user-connection-protocol';

const validSessionId = 'ses_12345678901234567890123456';

it('does not keep a separate legacy ws-protocol module', () => {
  expect(existsSync(resolve(dirname(fileURLToPath(import.meta.url)), 'ws-protocol.ts'))).toBe(
    false
  );
});

describe('CLIOutboundMessageSchema', () => {
  it('parses valid heartbeat', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [{ id: validSessionId, status: 'busy', title: 'Fix bug' }],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses heartbeat with empty sessions', () => {
    const msg = { type: 'heartbeat', sessions: [] };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses a heartbeat session with a scheduled status and wake time', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [
        {
          id: 'ses_scheduled',
          status: 'scheduled',
          scheduledAt: '2026-09-24T09:00:00.000Z',
          title: 'Wake later',
        },
      ],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.sessions[0]).toMatchObject({
        status: 'scheduled',
        scheduledAt: '2026-09-24T09:00:00.000Z',
      });
    }
  });

  it('parses a scheduled heartbeat session without a wake time', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [{ id: 'ses_scheduled', status: 'scheduled', title: 'Wake later' }],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.sessions[0]).not.toHaveProperty('scheduledAt');
    }
  });

  it('parses a heartbeat session whose producer sends an explicit null wake time', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [
        { id: 'ses_busy', status: 'busy', title: 'Working', scheduledAt: null },
        { id: 'ses_scheduled', status: 'scheduled', title: 'Wake later', scheduledAt: null },
      ],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.sessions.map(session => session.scheduledAt)).toEqual([
        undefined,
        undefined,
      ]);
      expect(result.data.sessions.map(session => session.status)).toEqual(['busy', 'scheduled']);
    }
  });

  it.each([
    {},
    { headRef: null, headSha: null },
    { headRef: 'feature/fix', headSha: null },
    { headRef: null, headSha: 'abc123' },
    { headRef: 'feature/fix', headSha: 'abc123' },
  ])('keeps all heartbeat sessions with nullable or omitted PR evidence: %j', evidence => {
    const prLink = {
      platform: 'github',
      prUrl: 'https://github.com/kilo/repo/pull/7',
      prNumber: 7,
      ...evidence,
    };
    const result = CLIOutboundMessageSchema.parse({
      type: 'heartbeat',
      sessions: [
        { id: validSessionId, status: 'busy', title: 'Linked session', prLink },
        { id: 'ses_other', status: 'idle', title: 'Other session' },
      ],
    });
    expect(result.type).toBe('heartbeat');
    if (result.type === 'heartbeat') {
      expect(result.sessions.map(session => session.id)).toEqual([validSessionId, 'ses_other']);
      expect(JSON.parse(JSON.stringify(result.sessions[0].prLink))).toEqual({
        platform: 'github',
        prUrl: 'https://github.com/kilo/repo/pull/7',
        prNumber: 7,
        ...(evidence.headRef ? { headRef: evidence.headRef } : {}),
        ...(evidence.headSha ? { headSha: evidence.headSha } : {}),
      });
    }
  });

  it.each([
    { headRef: '' },
    { headRef: 42 },
    { headRef: 'x'.repeat(257) },
    { headSha: '' },
    { headSha: false },
    { headSha: 'x'.repeat(65) },
    { platform: '' },
    { prNumber: -1 },
    { prNumber: 2_147_483_648 },
    { prUrl: 'x'.repeat(2049) },
  ])('rejects malformed PR input rather than treating it as absent: %j', invalid => {
    expect(
      CLIOutboundMessageSchema.safeParse({
        type: 'heartbeat',
        sessions: [
          {
            id: validSessionId,
            status: 'busy',
            title: 'Linked session',
            prLink: {
              platform: 'github',
              prUrl: 'https://github.com/kilo/repo/pull/7',
              prNumber: 7,
              headRef: null,
              headSha: null,
              ...invalid,
            },
          },
        ],
      }).success
    ).toBe(false);
  });

  it('does not let nullable PR evidence hide unrelated heartbeat errors', () => {
    expect(
      CLIOutboundMessageSchema.safeParse({
        type: 'heartbeat',
        sessions: [
          {
            id: validSessionId,
            status: 'busy',
            title: null,
            prLink: {
              platform: 'github',
              prUrl: 'https://github.com/kilo/repo/pull/7',
              prNumber: 7,
              headRef: null,
              headSha: null,
            },
          },
        ],
      }).success
    ).toBe(false);
  });

  it('parses heartbeat with instance and per-session platform (kilo remote CLI)', () => {
    const msg = {
      type: 'heartbeat',
      instance: { name: 'laptop-1', projectName: 'kilo', version: '0.1.2' },
      sessions: [
        {
          id: 'ses_1',
          status: 'busy',
          title: 'Remote session',
          platform: 'darwin',
        },
      ],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.instance).toEqual({
        name: 'laptop-1',
        projectName: 'kilo',
        version: '0.1.2',
      });
      expect(result.data.sessions[0]).toMatchObject({ platform: 'darwin' });
    }
  });

  it('parses instance without version (optional field)', () => {
    const msg = {
      type: 'heartbeat',
      instance: { name: 'laptop-1', projectName: 'kilo' },
      sessions: [],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.instance).toEqual({ name: 'laptop-1', projectName: 'kilo' });
    }
  });

  it.each(['cli', 'remote'])('preserves full %s metadata and both capabilities', kind => {
    const msg = {
      type: 'heartbeat',
      protocolVersion: '1',
      capabilities: { attachments: true, sessionClone: true },
      instance: {
        name: 'laptop-1',
        projectName: 'kilo',
        version: '0.1.2',
        kind,
        startedAt: '2026-08-28T12:34:56.789Z',
        gitBranch: 'feature/identity',
      },
      sessions: [{ id: 'ses_1', status: 'busy', title: 'Remote session', platform: 'darwin' }],
    };
    expect(CLIOutboundMessageSchema.parse(msg)).toEqual(msg);
  });

  it.each([
    ['kind', 'terminal'],
    ['kind', null],
    ['startedAt', '2026-08-28T12:34:56Z'],
    ['startedAt', '2026-08-28T12:34:56.78Z'],
    ['startedAt', '2026-08-28T12:34:56.7890Z'],
    ['startedAt', '2026-08-28T12:34:56.789+00:00'],
    ['startedAt', '2026-02-30T12:34:56.789Z'],
    ['startedAt', null],
    ['gitBranch', null],
  ])('rejects invalid instance %s: %s', (field, value) => {
    expect(
      CLIOutboundMessageSchema.safeParse({
        type: 'heartbeat',
        sessions: [],
        instance: { name: 'host', projectName: 'project', [field]: value },
      }).success
    ).toBe(false);
  });

  it.each([
    ['ASCII', 'a'.repeat(25)],
    ['ASCII 40 characters', 'a'.repeat(40)],
    ['ASCII at the limit', 'a'.repeat(MAX_GIT_BRANCH_LENGTH)],
    ['escaped characters', '\\"'.repeat(20)],
    ['CJK', '界'.repeat(25)],
    ['surrogate pairs', '\u{10400}'.repeat(25)],
  ])('keeps an instance branch of %s through unchanged', (_label, gitBranch) => {
    const heartbeat = {
      type: 'heartbeat',
      sessions: [],
      instance: { name: 'host', projectName: 'project', gitBranch },
    };
    expect(CLIOutboundMessageSchema.parse(JSON.parse(JSON.stringify(heartbeat)))).toEqual(
      heartbeat
    );
  });

  it('shortens an over-long instance branch to the shared limit', () => {
    for (const length of [300, MAX_GIT_BRANCH_LENGTH + 1]) {
      const heartbeat = {
        type: 'heartbeat',
        sessions: [],
        instance: { name: 'host', projectName: 'project', gitBranch: 'a'.repeat(length) },
      };
      const parsed = CLIOutboundMessageSchema.parse(heartbeat);
      expect(parsed.type).toBe('heartbeat');
      if (parsed.type === 'heartbeat') {
        expect(parsed.instance?.gitBranch).toBe('a'.repeat(MAX_GIT_BRANCH_LENGTH));
      }
    }
  });

  it('shortens an instance branch without leaving a lone high surrogate', () => {
    // The limit falls between the two halves of the first astral character.
    const gitBranch = 'a'.repeat(MAX_GIT_BRANCH_LENGTH - 1) + '\u{10400}'.repeat(30);
    const parsed = CLIOutboundMessageSchema.parse({
      type: 'heartbeat',
      sessions: [],
      instance: { name: 'host', projectName: 'project', gitBranch },
    });
    expect(parsed.type).toBe('heartbeat');
    if (parsed.type === 'heartbeat') {
      expect(parsed.instance?.gitBranch).toBe('a'.repeat(MAX_GIT_BRANCH_LENGTH - 1));
      expect(parsed.instance?.gitBranch).not.toMatch(/[\uD800-\uDBFF]$/);
    }
  });

  it('rejects instance with empty name', () => {
    const msg = {
      type: 'heartbeat',
      instance: { name: '', projectName: 'kilo' },
      sessions: [],
    };
    expect(CLIOutboundMessageSchema.safeParse(msg).success).toBe(false);
  });

  it('rejects instance with oversize name', () => {
    const msg = {
      type: 'heartbeat',
      instance: { name: 'x'.repeat(65), projectName: 'kilo' },
      sessions: [],
    };
    expect(CLIOutboundMessageSchema.safeParse(msg).success).toBe(false);
  });

  it('rejects per-session platform that exceeds the 32-char cap', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [{ id: 'ses_1', status: 'busy', title: 't', platform: 'x'.repeat(33) }],
    };
    expect(CLIOutboundMessageSchema.safeParse(msg).success).toBe(false);
  });

  it('parses legacy heartbeat without instance or platform (backward compat regression)', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [{ id: 'ses_1', status: 'busy', title: 'Legacy' }],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.instance).toBeUndefined();
      expect(result.data.sessions[0]).not.toHaveProperty('platform');
    }
  });

  it('parses heartbeat with parentSessionId on sessions', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [
        { id: 'root-1', status: 'busy', title: 'Root' },
        { id: 'child-1', status: 'busy', title: 'Child', parentSessionId: 'root-1' },
      ],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.sessions[1]).toHaveProperty('parentSessionId', 'root-1');
    }
  });

  it('parses heartbeat without parentSessionId (backward compat)', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [{ id: 'ses_1', status: 'busy', title: 'Session' }],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.sessions[0]).not.toHaveProperty('parentSessionId');
    }
  });

  it('rejects heartbeat with null title', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [{ id: validSessionId, status: 'busy', title: null }],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(false);
  });

  it('parses valid event', () => {
    const msg = {
      type: 'event',
      sessionId: validSessionId,
      event: 'message.updated',
      data: { id: 'msg_1' },
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses valid response', () => {
    const msg = { type: 'response', id: 'req_abc', result: { ok: true } };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses response with error only', () => {
    const msg = { type: 'response', id: 'req_err', error: 'not found' };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses event with parentSessionId', () => {
    const msg = {
      type: 'event',
      sessionId: validSessionId,
      parentSessionId: 'parent-ses-1',
      event: 'message.updated',
      data: { id: 'msg-1' },
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toHaveProperty('parentSessionId', 'parent-ses-1');
    }
  });

  it('parses event without parentSessionId (backward compat)', () => {
    const msg = {
      type: 'event',
      sessionId: validSessionId,
      event: 'message.updated',
      data: { id: 'msg-1' },
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty('parentSessionId');
    }
  });

  it('rejects unknown type', () => {
    const msg = { type: 'unknown' };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(false);
  });
});

describe('CLIOutboundMessageSchema capabilities', () => {
  const baseSession = { id: 'ses_cap_1', status: 'busy', title: 'cap' };

  it('accepts capabilities.attachments: true on a heartbeat', () => {
    const msg = {
      type: 'heartbeat',
      protocolVersion: '1',
      capabilities: { attachments: true },
      sessions: [baseSession],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.capabilities).toEqual({ attachments: true });
    }
  });

  it('accepts capabilities.attachments: false on a heartbeat', () => {
    const msg = {
      type: 'heartbeat',
      capabilities: { attachments: false },
      sessions: [baseSession],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.capabilities).toEqual({ attachments: false });
    }
  });

  it('accepts an absent capabilities field on a heartbeat (legacy CLI)', () => {
    const msg = { type: 'heartbeat', sessions: [baseSession] };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.capabilities).toBeUndefined();
    }
  });

  it('accepts an empty capabilities object on a heartbeat', () => {
    const msg = {
      type: 'heartbeat',
      capabilities: {},
      sessions: [baseSession],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.capabilities).toEqual({});
    }
  });

  it('rejects a non-boolean capabilities.attachments value', () => {
    const msg = {
      type: 'heartbeat',
      capabilities: { attachments: 'yes' },
      sessions: [baseSession],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(false);
  });

  it('accepts capabilities.sessionClone: true on a heartbeat', () => {
    const msg = {
      type: 'heartbeat',
      capabilities: { sessionClone: true },
      sessions: [baseSession],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.capabilities).toEqual({ sessionClone: true });
    }
  });

  it('accepts an absent sessionClone flag (legacy CLI)', () => {
    const msg = {
      type: 'heartbeat',
      capabilities: { attachments: true },
      sessions: [baseSession],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.capabilities).toEqual({ attachments: true });
    }
  });

  it('accepts capabilities.sessionCloneAtMessage beside sessionClone', () => {
    const msg = {
      type: 'heartbeat',
      capabilities: { sessionClone: true, sessionCloneAtMessage: true },
      sessions: [baseSession],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.capabilities).toEqual({ sessionClone: true, sessionCloneAtMessage: true });
    }
  });
});

describe('CLIOutboundMessageSchema prLink', () => {
  const baseSession = { id: 'ses_pr_1', status: 'busy', title: 'PR session' };

  it('parses a heartbeat session with a prLink', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [
        {
          ...baseSession,
          prLink: { platform: 'github', prUrl: 'https://github.com/o/r/pull/42', prNumber: 42 },
        },
      ],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.sessions[0].prLink).toEqual({
        platform: 'github',
        prUrl: 'https://github.com/o/r/pull/42',
        prNumber: 42,
      });
    }
  });

  it('parses a legacy heartbeat session without prLink', () => {
    const msg = { type: 'heartbeat', sessions: [baseSession] };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.sessions[0]).not.toHaveProperty('prLink');
    }
  });

  it('parses a prLink with headRef and headSha evidence', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [
        {
          ...baseSession,
          prLink: {
            platform: 'github',
            prUrl: 'https://github.com/o/r/pull/42',
            prNumber: 42,
            headRef: 'fix/typo',
            headSha: 'abc123',
          },
        },
      ],
    };
    const result = CLIOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'heartbeat') {
      expect(result.data.sessions[0].prLink).toEqual({
        platform: 'github',
        prUrl: 'https://github.com/o/r/pull/42',
        prNumber: 42,
        headRef: 'fix/typo',
        headSha: 'abc123',
      });
    }
  });

  it('rejects a prLink with an oversize prUrl', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [
        {
          ...baseSession,
          prLink: { platform: 'github', prUrl: 'x'.repeat(2049), prNumber: 42 },
        },
      ],
    };
    expect(CLIOutboundMessageSchema.safeParse(msg).success).toBe(false);
  });

  it('rejects a prLink with a non-positive prNumber', () => {
    for (const prNumber of [0, -1]) {
      const msg = {
        type: 'heartbeat',
        sessions: [
          {
            ...baseSession,
            prLink: { platform: 'github', prUrl: 'https://github.com/o/r/pull/1', prNumber },
          },
        ],
      };
      expect(CLIOutboundMessageSchema.safeParse(msg).success).toBe(false);
    }
  });

  it('rejects a prLink with an empty platform', () => {
    const msg = {
      type: 'heartbeat',
      sessions: [
        {
          ...baseSession,
          prLink: { platform: '', prUrl: 'https://github.com/o/r/pull/1', prNumber: 1 },
        },
      ],
    };
    expect(CLIOutboundMessageSchema.safeParse(msg).success).toBe(false);
  });
});

describe('CLIInboundMessageSchema', () => {
  it('parses valid subscribe', () => {
    const msg = { type: 'subscribe', sessionId: validSessionId };
    const result = CLIInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses valid unsubscribe', () => {
    const msg = { type: 'unsubscribe', sessionId: validSessionId };
    const result = CLIInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses valid command', () => {
    const msg = {
      type: 'command',
      id: 'cmd_1',
      command: 'send_message',
      sessionId: validSessionId,
      data: { text: 'hello' },
    };
    const result = CLIInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses command without sessionId', () => {
    const msg = {
      type: 'command',
      id: 'cmd_2',
      command: 'list_sessions',
      data: null,
    };
    const result = CLIInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses valid system', () => {
    const msg = { type: 'system', event: 'web.connected', data: {} };
    const result = CLIInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('rejects subscribe with missing sessionId', () => {
    const msg = { type: 'subscribe' };
    const result = CLIInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(false);
  });

  it('parses valid heartbeat_ack', () => {
    const msg = { type: 'heartbeat_ack' };
    const result = CLIInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });
});

describe('WebOutboundMessageSchema', () => {
  it('parses valid subscribe', () => {
    const msg = { type: 'subscribe', sessionId: validSessionId };
    const result = WebOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses valid unsubscribe', () => {
    const msg = { type: 'unsubscribe', sessionId: validSessionId };
    const result = WebOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses valid command', () => {
    const msg = {
      type: 'command',
      id: 'req_1',
      command: 'send_message',
      sessionId: validSessionId,
      data: { text: 'hi' },
    };
    const result = WebOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses command with connectionId', () => {
    const msg = {
      type: 'command',
      id: 'req_2',
      command: 'start_session',
      connectionId: 'conn_1',
      data: {},
    };
    const result = WebOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses viewer ping with a nonce', () => {
    const result = WebOutboundMessageSchema.safeParse({ type: 'ping', nonce: 'ping-1' });
    expect(result.success).toBe(true);
  });

  it('rejects viewer ping without a nonce', () => {
    const result = WebOutboundMessageSchema.safeParse({ type: 'ping' });
    expect(result.success).toBe(false);
  });

  it('rejects command without id', () => {
    const msg = { type: 'command', command: 'test', data: {} };
    const result = WebOutboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(false);
  });
});

describe('WebInboundMessageSchema', () => {
  it('parses valid event', () => {
    const msg = {
      type: 'event',
      sessionId: validSessionId,
      event: 'session.updated',
      data: {},
    };
    const result = WebInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses valid system', () => {
    const msg = {
      type: 'system',
      event: 'cli.connected',
      data: { connectionId: 'conn_1' },
    };
    const result = WebInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses valid response', () => {
    const msg = { type: 'response', id: 'req_abc', result: { success: true } };
    const result = WebInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('parses viewer pong with a nonce', () => {
    const result = WebInboundMessageSchema.safeParse({ type: 'pong', nonce: 'ping-1' });
    expect(result.success).toBe(true);
  });

  it('rejects viewer pong without a nonce', () => {
    const result = WebInboundMessageSchema.safeParse({ type: 'pong' });
    expect(result.success).toBe(false);
  });

  it('parses event with parentSessionId', () => {
    const msg = {
      type: 'event',
      sessionId: validSessionId,
      parentSessionId: 'parent-ses-1',
      event: 'message.updated',
      data: { id: 'msg-1' },
    };
    const result = WebInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toHaveProperty('parentSessionId', 'parent-ses-1');
    }
  });

  it('parses event without parentSessionId (backward compat)', () => {
    const msg = {
      type: 'event',
      sessionId: validSessionId,
      event: 'session.updated',
      data: {},
    };
    const result = WebInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty('parentSessionId');
    }
  });

  it('rejects unknown type', () => {
    const msg = { type: 'unknown', data: {} };
    const result = WebInboundMessageSchema.safeParse(msg);
    expect(result.success).toBe(false);
  });
});

describe('SessionEventPayloadSchema', () => {
  it('parses workspace updates without a session ID', () => {
    const event = {
      type: 'workspace.updated',
      data: { worktreeId: 'worktree_11111111-1111-4111-8111-111111111111' },
    };
    expect(SessionEventPayloadSchema.parse(event)).toEqual(event);
    expect(SessionEventPayloadSchema.safeParse({ ...event, data: {} }).success).toBe(false);
  });

  it.each([undefined, null, 'worktree_11111111-1111-4111-8111-111111111111'])(
    'accepts deletion events with worktree ID %s',
    worktreeId => {
      const data = {
        source: 'v2',
        sessionId: validSessionId,
        parentSessionId: null,
        organizationId: null,
        gitUrl: null,
        gitBranch: null,
        createdOnPlatform: 'web',
        deletedAt: '2026-01-01T00:00:02.000Z',
        ...(worktreeId === undefined ? {} : { worktreeId }),
      };
      expect(SessionEventPayloadSchema.parse({ type: 'session.deleted', data })).toEqual({
        type: 'session.deleted',
        data,
      });
    }
  );

  const session = {
    source: 'v2',
    sessionId: validSessionId,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:01.000Z',
    title: 'Test',
    createdOnPlatform: 'web',
    organizationId: null,
    gitUrl: null,
    gitBranch: null,
    parentSessionId: null,
    status: 'idle',
    statusUpdatedAt: null,
  };

  it('parses semantic v2 session events', () => {
    const events = [
      { type: 'session.created', data: { source: 'v2', session, changedAt: session.updatedAt } },
      { type: 'session.updated', data: { source: 'v2', session, changedAt: session.updatedAt } },
      {
        type: 'session.status.updated',
        data: {
          source: 'v2',
          session,
          previousStatus: null,
          status: 'idle',
          statusUpdatedAt: null,
          changedAt: session.updatedAt,
        },
      },
      {
        type: 'session.deleted',
        data: {
          source: 'v2',
          sessionId: validSessionId,
          parentSessionId: null,
          organizationId: null,
          gitUrl: null,
          gitBranch: null,
          createdOnPlatform: 'web',
          deletedAt: '2026-01-01T00:00:02.000Z',
        },
      },
    ];

    for (const event of events) {
      expect(SessionEventPayloadSchema.safeParse(event).success).toBe(true);
    }
  });

  it.each(['session.created', 'session.updated'] as const)(
    'preserves a worktree ID in %s events',
    type => {
      const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
      const result = SessionEventPayloadSchema.parse({
        type,
        data: {
          source: 'v2',
          session: { ...session, worktreeId },
          changedAt: session.updatedAt,
        },
      });

      expect(result.data).toHaveProperty('session.worktreeId', worktreeId);
    }
  );

  it('preserves a worktree ID in full-row status events', () => {
    const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    const result = SessionEventPayloadSchema.parse({
      type: 'session.status.updated',
      data: {
        source: 'v2',
        session: { ...session, worktreeId },
        previousStatus: null,
        status: 'idle',
        statusUpdatedAt: null,
        changedAt: session.updatedAt,
      },
    });

    expect(result.data).toHaveProperty('session.worktreeId', worktreeId);
  });

  it('preserves a wake time in session rows', () => {
    const scheduledAt = '2026-09-24T09:00:00.000Z';
    const result = SessionEventPayloadSchema.parse({
      type: 'session.created',
      data: {
        source: 'v2',
        session: { ...session, status: 'scheduled', scheduledAt },
        changedAt: session.updatedAt,
      },
    });

    expect(result.data).toHaveProperty('session.scheduledAt', scheduledAt);
  });

  it('parses status-updated payloads carrying scheduled and scheduledAt', () => {
    const scheduledAt = '2026-09-24T09:00:00.000Z';
    const fullRow = SessionEventPayloadSchema.safeParse({
      type: 'session.status.updated',
      data: {
        source: 'v2',
        session: { ...session, status: 'scheduled', scheduledAt },
        previousStatus: 'idle',
        status: 'scheduled',
        scheduledAt,
        statusUpdatedAt: '2026-09-23T00:00:02.000Z',
        changedAt: '2026-09-23T00:00:02.000Z',
      },
    });
    expect(fullRow.success).toBe(true);
    if (fullRow.success) {
      expect(fullRow.data.data).toHaveProperty('session.scheduledAt', scheduledAt);
      expect(fullRow.data.data).toHaveProperty('scheduledAt', scheduledAt);
    }

    const lightweight = SessionEventPayloadSchema.safeParse({
      type: 'session.status.updated',
      data: {
        source: 'v2',
        sessionId: validSessionId,
        previousStatus: 'idle',
        status: 'scheduled',
        scheduledAt,
        statusUpdatedAt: '2026-09-23T00:00:02.000Z',
        changedAt: '2026-09-23T00:00:02.000Z',
      },
    });
    expect(lightweight.success).toBe(true);
    if (lightweight.success) {
      expect(lightweight.data.data).toHaveProperty('scheduledAt', scheduledAt);
    }
  });

  it.each([null, undefined])('accepts legacy sessions with worktree ID %s', worktreeId => {
    const result = SessionEventPayloadSchema.parse({
      type: 'session.created',
      data: {
        source: 'v2',
        session: { ...session, ...(worktreeId === undefined ? {} : { worktreeId }) },
        changedAt: session.updatedAt,
      },
    });

    expect('session' in result.data ? result.data.session.worktreeId : undefined).toBe(worktreeId);
  });

  it('parses lightweight status update payloads during rollout compatibility', () => {
    const result = SessionEventPayloadSchema.safeParse({
      type: 'session.status.updated',
      data: {
        source: 'v2',
        sessionId: validSessionId,
        previousStatus: 'idle',
        status: 'busy',
        statusUpdatedAt: '2026-01-01T00:00:02.000Z',
        updatedAt: '2026-01-01T00:00:02.000Z',
        changedAt: '2026-01-01T00:00:02.000Z',
      },
    });

    expect(result.success).toBe(true);
  });

  it('accepts unknown v2 session statuses instead of dropping the event', () => {
    const events = [
      {
        type: 'session.updated',
        data: {
          source: 'v2',
          session: { ...session, status: 'unknown' },
          changedAt: session.updatedAt,
        },
      },
      {
        type: 'session.status.updated',
        data: {
          source: 'v2',
          session,
          previousStatus: 'active',
          status: 'idle',
          statusUpdatedAt: null,
          changedAt: session.updatedAt,
        },
      },
      {
        type: 'session.status.updated',
        data: {
          source: 'v2',
          session,
          previousStatus: null,
          status: 'active',
          statusUpdatedAt: null,
          changedAt: session.updatedAt,
        },
      },
    ];

    for (const event of events) {
      expect(SessionEventPayloadSchema.safeParse(event).success).toBe(true);
    }
  });

  it('rejects non-v2 source and legacy identity fields', () => {
    const result = SessionEventPayloadSchema.safeParse({
      type: 'session.created',
      data: {
        source: 'v1',
        session: { ...session, kiloUserId: 'usr_1', projectId: 'proj_1', platform: 'web' },
        changedAt: session.updatedAt,
      },
    });

    expect(result.success).toBe(false);
  });
});

describe('extra fields', () => {
  it('strips unknown fields by default on strict objects', () => {
    const msg = {
      type: 'subscribe',
      sessionId: validSessionId,
      extra: 'should-be-stripped',
    };
    const result = WebOutboundMessageSchema.parse(msg);
    expect(result).not.toHaveProperty('extra');
  });
});

describe('CLIOutboundMessageSchema heartbeat session bounds', () => {
  function row(overrides: Record<string, unknown> = {}) {
    return { id: validSessionId, status: 'permission', title: 'Session title', ...overrides };
  }

  function heartbeat(sessions: unknown[]) {
    return { type: 'heartbeat', sessions };
  }

  /** Parsed heartbeat rows; fails the test when the frame is refused. */
  function parsedRows(sessions: unknown[]) {
    const parsed = CLIOutboundMessageSchema.parse(heartbeat(sessions));
    if (parsed.type !== 'heartbeat') throw new Error('expected a heartbeat frame');
    return parsed.sessions;
  }

  function rows(count: number) {
    return Array.from({ length: count }, (_, index) =>
      row({ id: `ses_${String(index).padStart(26, '0')}` })
    );
  }

  it('parses a heartbeat at the session count limit', () => {
    expect(
      CLIOutboundMessageSchema.safeParse(heartbeat(rows(MAX_HEARTBEAT_SESSIONS))).success
    ).toBe(true);
  });

  it('parses a heartbeat one session over the session limit', () => {
    // The relay's live bound is enforced when the frame is handled; a larger
    // frame still carries the connection's liveness.
    expect(
      CLIOutboundMessageSchema.safeParse(heartbeat(rows(MAX_HEARTBEAT_SESSIONS + 1))).success
    ).toBe(true);
  });

  it('parses a session whose values sit at their limits', () => {
    const session = row({
      id: `ses_${'a'.repeat(MAX_HEARTBEAT_SESSION_ID_LENGTH - 4)}`,
      status: 's'.repeat(MAX_HEARTBEAT_STATUS_LENGTH),
      title: 't'.repeat(MAX_HEARTBEAT_TITLE_LENGTH),
      gitUrl: `https://example.invalid/${'r'.repeat(MAX_HEARTBEAT_GIT_URL_LENGTH - 25)}`,
      gitBranch: 'b'.repeat(MAX_HEARTBEAT_GIT_BRANCH_LENGTH),
      parentSessionId: 'p'.repeat(MAX_HEARTBEAT_PARENT_SESSION_ID_LENGTH),
    });
    expect(CLIOutboundMessageSchema.safeParse(heartbeat([session])).success).toBe(true);
  });

  it.each([
    ['id', MAX_HEARTBEAT_SESSION_ID_LENGTH],
    ['status', MAX_HEARTBEAT_STATUS_LENGTH],
    ['parentSessionId', MAX_HEARTBEAT_PARENT_SESSION_ID_LENGTH],
  ])('refuses a session whose %s is one character over its limit', (field, limit) => {
    const result = CLIOutboundMessageSchema.safeParse(
      heartbeat([row({ [field]: 'x'.repeat(limit + 1) })])
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({ path: ['sessions', 0, field] })
      );
    }
  });

  it.each([
    ['title', MAX_HEARTBEAT_TITLE_LENGTH],
    ['gitUrl', MAX_HEARTBEAT_GIT_URL_LENGTH],
    ['gitBranch', MAX_HEARTBEAT_GIT_BRANCH_LENGTH],
  ])('shortens %s to its limit', (field, limit) => {
    const [session] = parsedRows([row({ [field]: 'x'.repeat(limit + 1) })]);
    expect(session?.[field as 'title']).toHaveLength(limit);
  });

  it('shortens an over-limit title without leaving a lone surrogate', () => {
    // The limit falls between the two halves of the last code point.
    const title = `${'a'.repeat(MAX_HEARTBEAT_TITLE_LENGTH - 1)}😀`;
    const [session] = parsedRows([row({ title })]);
    expect(session?.title).toBe('a'.repeat(MAX_HEARTBEAT_TITLE_LENGTH - 1));
  });

  it('shortens an over-limit gitUrl without leaving a lone surrogate', () => {
    const gitUrl = `${'u'.repeat(MAX_HEARTBEAT_GIT_URL_LENGTH - 1)}😀`;
    const [session] = parsedRows([row({ gitUrl })]);
    expect(session?.gitUrl).toBe('u'.repeat(MAX_HEARTBEAT_GIT_URL_LENGTH - 1));
  });

  it('treats an over-limit wake time as absent', () => {
    const [session] = parsedRows([
      row({
        status: 'scheduled',
        scheduledAt: 'z'.repeat(MAX_HEARTBEAT_SCHEDULED_AT_LENGTH + 1),
      }),
    ]);
    // The over-limit value is not carried into the parsed row.
    expect(session?.scheduledAt).toBeUndefined();
    expect(JSON.stringify(session)).not.toContain('zzzz');
  });

  it('reports the advertised count of a heartbeat over the session limit', () => {
    expect(heartbeatSessionCount(heartbeat(rows(MAX_HEARTBEAT_SESSIONS + 1)))).toBe(
      MAX_HEARTBEAT_SESSIONS + 1
    );
  });

  it('reports no count for a frame that is not a heartbeat with a session list', () => {
    expect(heartbeatSessionCount({ type: 'event', sessionId: validSessionId })).toBeUndefined();
    expect(heartbeatSessionCount({ type: 'heartbeat', sessions: 'nope' })).toBeUndefined();
    expect(heartbeatSessionCount(null)).toBeUndefined();
  });
});
