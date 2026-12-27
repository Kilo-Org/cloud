import { describe, expect, it, vi } from 'vitest';
import { fetchGitLabInstance } from './gitlab-instance-fetch.js';

describe('fetchGitLabInstance', () => {
  it.each([
    'https://127.0.0.1',
    'https://2130706433',
    'https://0x7f.1',
    'https://10.1.2.3',
    'https://100.64.0.1',
    'https://169.254.169.254',
    'https://172.16.0.1',
    'https://192.168.1.1',
    `https://${[192, 31, 196, 1].join('.')}`,
    `https://${[192, 52, 193, 1].join('.')}`,
    `https://${[192, 88, 99, 1].join('.')}`,
    `https://${[192, 175, 48, 1].join('.')}`,
    'https://[::1]',
    'https://[::ffff:10.0.0.1]',
    'https://[fd00::1]',
    'https://localhost',
    'https://localhost.',
    'https://gitlab.localhost',
    'https://gitlab.local',
    'https://metadata.google.internal',
    'https://gitlab',
    'http://gitlab.example.com',
  ])('never sends a request to %s', async instance => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(fetchGitLabInstance(`${instance}/oauth/token`, {}, fetchImpl)).rejects.toThrow(
      'not public'
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['https://gitlab.com', 'https://gitlab.example.com:8443/gitlab', 'https://8.8.8.8'])(
    'sends the request to %s without following redirects',
    async instance => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response());
      await fetchGitLabInstance(`${instance}/oauth/token`, { method: 'POST' }, fetchImpl);
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`${instance}/oauth/token`, {
        method: 'POST',
        redirect: 'manual',
      });
    }
  );
});
