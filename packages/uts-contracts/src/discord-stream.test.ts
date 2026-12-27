import { describe, expect, it } from 'vitest';
import {
  DISCORD_RUN_STREAM_PATHS,
  DISCORD_RUN_STREAM_WORKLOADS,
  discordRunStreamWorkloadForScope,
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
