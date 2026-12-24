import { beforeEach, describe, expect, it } from 'vitest';

import { attempts, forgetCache, observedConfigs, reconcile, revisionOf } from './remote-mcp-cache';
import { type StoredRemoteMcpServer } from './remote-mcp-store';

function server(fields: Partial<StoredRemoteMcpServer> = {}): StoredRemoteMcpServer {
  return {
    id: 'alpha',
    name: 'Alpha',
    url: 'https://alpha.example/mcp',
    auth: { type: 'none' },
    enabled: true,
    ...fields,
  };
}

beforeEach(() => {
  forgetCache();
});

describe('the recorded server configs', () => {
  it('returns only the server whose config moved on and bumps its revision', () => {
    expect(reconcile([server()])).toEqual(['alpha']);
    expect(revisionOf('alpha')).toBe(1);
    expect(reconcile([server()])).toEqual([]);

    expect(reconcile([server({ enabled: false })])).toEqual(['alpha']);
    expect(revisionOf('alpha')).toBe(2);
  });

  it('drops every recorded config, attempt and revision when the cache is forgotten', () => {
    reconcile([server()]);
    attempts.set('alpha', { generation: 1, config: 'config' });

    forgetCache();

    expect(observedConfigs.size).toBe(0);
    expect(attempts.size).toBe(0);
    expect(revisionOf('alpha')).toBe(0);
    expect(reconcile([server()])).toEqual(['alpha']);
  });
});
