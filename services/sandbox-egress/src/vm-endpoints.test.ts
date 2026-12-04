import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import { createVmEndpointServer } from './vm-endpoints.js';

const grant: AwsStackProxyGrant = {
  address: '127.0.0.1',
  instanceId: 'i-0123456789abcdef0',
  sandboxId: 'sbx_test',
  allocationId: '11111111-1111-4111-8111-111111111111',
  allocationRef: 'allocation-1',
  audit: true,
  interceptedHosts: [],
};

async function serve(granted: boolean) {
  const launch = vi.fn(async (_grant: AwsStackProxyGrant) => Response.json({ argv: ['wrapper'] }));
  const stopped = vi.fn(async (_grant: AwsStackProxyGrant) => {});
  const lookup = vi.fn((source: string | undefined) =>
    granted && source?.endsWith('127.0.0.1') ? grant : undefined
  );
  const server = createVmEndpointServer({
    lookup,
    certificateAuthority: () => '-----BEGIN CERTIFICATE-----\n',
    launch,
    stopped,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server address');
  const call = (path: string, method = 'GET') =>
    fetch(`http://127.0.0.1:${address.port}${path}`, { method });
  return { server, call, launch, stopped };
}

describe('stack proxy VM endpoints', () => {
  it('serves the CA to any source and denies grant endpoints without a grant', async () => {
    const f = await serve(false);
    try {
      const ca = await f.call('/ca.pem');
      expect(ca.status).toBe(200);
      expect(await ca.text()).toContain('BEGIN CERTIFICATE');
      expect((await f.call('/launch')).status).toBe(403);
      expect((await f.call('/stopped', 'POST')).status).toBe(403);
      expect((await f.call('/other')).status).toBe(404);
      expect(f.launch).not.toHaveBeenCalled();
      expect(f.stopped).not.toHaveBeenCalled();
    } finally {
      f.server.close();
    }
  });

  it('serves the launch document and records a clean stop for the source grant', async () => {
    const f = await serve(true);
    try {
      const launch = await f.call('/launch');
      expect(launch.status).toBe(200);
      expect(launch.headers.get('cache-control')).toBe('no-store');
      expect(await launch.json()).toEqual({ argv: ['wrapper'] });
      expect(f.launch).toHaveBeenCalledWith(grant, expect.anything());
      expect((await f.call('/stopped', 'POST')).status).toBe(204);
      expect(f.stopped).toHaveBeenCalledWith(grant, expect.anything());
      expect((await f.call('/stopped')).status).toBe(405);
      expect((await f.call('/launch', 'POST')).status).toBe(405);
    } finally {
      f.server.close();
    }
  });
});
