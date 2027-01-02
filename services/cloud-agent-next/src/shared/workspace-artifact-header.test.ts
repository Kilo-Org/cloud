import { describe, expect, it, vi } from 'vitest';

const SENTINEL_HEADER = 'X-Sentinel-SHA256';

vi.mock('./workspace-artifacts.js', () => ({
  WORKSPACE_ARTIFACT_SHA256_HEADER: SENTINEL_HEADER,
}));

const { createSandboxTransferClient } =
  await import('../../wrapper/src/control/sandbox-transfer-client.js');

function createClient(fetches: RequestInit[]): ReturnType<typeof createSandboxTransferClient> {
  return createSandboxTransferClient({
    baseUrl: 'https://worker.example/sandbox-transfer/a/b/c',
    grant: 'launch-grant',
    expiresAt: Date.now() + 60_000,
    fetch: async (_url, init) => {
      fetches.push(init);
      return new Response(null, { status: 204 });
    },
  });
}

describe('workspace artifact hash header', () => {
  it('sends the shared header constant when a digest is supplied', async () => {
    const fetches: RequestInit[] = [];
    const digest = 'a'.repeat(64);
    await createClient(fetches).put('reports/summary.pdf', { body: 'payload', sha256: digest });

    expect(fetches).toHaveLength(1);
    expect(fetches[0]?.headers).toMatchObject({ [SENTINEL_HEADER]: digest });
  });

  it('omits the hash header when no digest is supplied', async () => {
    const fetches: RequestInit[] = [];
    await createClient(fetches).put('reports/summary.pdf', { body: 'payload' });

    expect(fetches).toHaveLength(1);
    const headers = fetches[0]?.headers as Record<string, string>;
    expect(headers[SENTINEL_HEADER]).toBeUndefined();
    expect(headers['X-Content-SHA256']).toBeUndefined();
  });
});
