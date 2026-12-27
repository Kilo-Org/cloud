import { describe, expect, it } from 'vitest';
import {
  DISCORD_RUN_STREAM_PATHS,
  DISCORD_RUN_STREAM_TICKET_PREFIX,
  DISCORD_RUN_STREAM_WORKLOADS,
  discordRunStreamWorkloadForScope,
  discordStreamTicket,
} from './discord-stream';

describe('discord run stream workloads', () => {
  it('declares the authorized workload for every stream path', () => {
    expect(DISCORD_RUN_STREAM_WORKLOADS).toEqual({
      '/internal/discord-stream/register': 'cloud-agent-next',
      '/internal/discord-stream/issue': 'web',
      '/internal/discord-stream/redeem': 'cloud-agent-next',
    });
    expect(Object.keys(DISCORD_RUN_STREAM_WORKLOADS).sort()).toEqual(
      Object.keys(DISCORD_RUN_STREAM_PATHS).sort()
    );
  });

  it('resolves each scope to its path workload', () => {
    for (const [path, scope] of Object.entries(DISCORD_RUN_STREAM_PATHS)) {
      expect(discordRunStreamWorkloadForScope(scope)).toBe(
        DISCORD_RUN_STREAM_WORKLOADS[path as keyof typeof DISCORD_RUN_STREAM_PATHS]
      );
    }
  });

  it('returns undefined for unknown scopes and Object prototype keys', () => {
    for (const scope of ['', 'unknown', 'toString', 'constructor', '__proto__']) {
      expect(discordRunStreamWorkloadForScope(scope)).toBeUndefined();
    }
  });
});

describe('discordStreamTicket', () => {
  it('uses the canonical ds1. prefix', () => {
    expect(DISCORD_RUN_STREAM_TICKET_PREFIX).toBe('ds1.');
  });

  it('accepts the canonical prefix followed by a 43-character base64url body', () => {
    const ticket = `${DISCORD_RUN_STREAM_TICKET_PREFIX}${'A'.repeat(43)}`;
    expect(discordStreamTicket.safeParse({ ticket }).success).toBe(true);
  });

  it('escapes regex metacharacters in the prefix so the dot is literal', () => {
    const ticket = `ds1X${'A'.repeat(43)}`;
    expect(discordStreamTicket.safeParse({ ticket }).success).toBe(false);
  });

  it('rejects a different prefix', () => {
    const ticket = `ds2.${'A'.repeat(43)}`;
    expect(discordStreamTicket.safeParse({ ticket }).success).toBe(false);
  });

  it('rejects a body shorter than 43 characters', () => {
    const ticket = `${DISCORD_RUN_STREAM_TICKET_PREFIX}${'A'.repeat(42)}`;
    expect(discordStreamTicket.safeParse({ ticket }).success).toBe(false);
  });
});
