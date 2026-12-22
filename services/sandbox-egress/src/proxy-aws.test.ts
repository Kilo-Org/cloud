import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import { createProxyAws, type InstanceIdentity, type InstanceRole } from './proxy-aws.js';

const identity: InstanceIdentity = {
  accountId: '123456789012',
  region: 'us-east-1',
  instanceId: 'i-0123456789abcdef0',
};
const credentials = {
  accessKeyId: 'ASIATEST000000000000',
  secretAccessKey: 'test-secret',
  sessionToken: 'test-token',
  expiresAt: Date.now() + 3_600_000,
};
const role: InstanceRole = {
  identity: async () => identity,
  credentials: async () => credentials,
  networkState: async () => ({
    interfaceId: 'eni-0123456789abcdef0',
    primaryPrivateIp: '10.84.0.2',
    localIpv4s: ['10.84.0.2'],
  }),
};
const grant: AwsStackProxyGrant = {
  address: '10.84.0.2',
  instanceId: identity.instanceId,
  sandboxId: 'sbx_test',
  allocationId: '11111111-1111-4111-8111-111111111111',
  allocationRef: 'allocation-1',
  audit: false,
  interceptedHosts: [],
};
const markerName = `${createHash('sha256')
  .update(`${grant.instanceId}\0${grant.allocationId}`)
  .digest('hex')}.json`;

describe('stack proxy AWS launch markers', () => {
  it('records a delivered launch with a conditional create and reports an existing record', async () => {
    const requests: Request[] = [];
    const statuses = [200, 412];
    const aws = createProxyAws({
      role,
      identity,
      bucket: 'customer-artifacts',
      fetch: async request => {
        requests.push(request);
        return new Response(null, { status: statuses.shift() ?? 500 });
      },
    });
    expect(await aws.consumeLaunch(grant, new AbortController().signal)).toBe(true);
    expect(await aws.consumeLaunch(grant, new AbortController().signal)).toBe(false);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.method).toBe('PUT');
      expect(request.headers.get('if-none-match')).toBe('*');
      expect(new URL(request.url).hostname).toBe('customer-artifacts.s3.us-east-1.amazonaws.com');
      expect(new URL(request.url).pathname).toBe(`/kilo/stopped/launch-consumed/${markerName}`);
    }
  });

  it('fails when the marker cannot be written', async () => {
    const aws = createProxyAws({
      role,
      identity,
      bucket: 'customer-artifacts',
      fetch: async () => new Response(null, { status: 403 }),
    });
    await expect(aws.consumeLaunch(grant, new AbortController().signal)).rejects.toMatchObject({
      status: 403,
    });
  });
});
