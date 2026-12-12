import { describe, expect, it } from 'vitest';
import { mintNetworkSecretGrants } from '../network-secrets/grants.js';
import { sessionScmMemberIds } from '../scm-broker/admission.js';
import {
  prepareCredentialGrant,
  type CredentialGrantPreparation,
} from '../sandbox-control/session-credentials.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import { AwsEgressAdmissionError } from './aws-egress-error.js';
import { admitAwsNetworkSecret } from './aws-network-secret-admission.js';

const installation = '0b7d1c9e-2f4a-4c8b-9e1d-3a5f7c9b1d2e';
const ref = {
  installation,
  parameter: `/kilo/${installation}/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c0e1b`,
  version: 2,
};
const sandboxId = 'ses-abcdef';
const proof = { instanceId: 'i-0123456789abcdef0', allocationId: 'allocation-1' };

async function fixture(
  secret: Record<string, unknown> = { aws: ref },
  policy: { allowlist?: string[]; installation?: string } = {}
) {
  const snapshot = {
    SERVICE_TOKEN: { ...secret, allowedHosts: ['api.example.com'], locations: ['header'] },
  };
  const now = Date.now();
  const preparation: CredentialGrantPreparation = {
    env: {
      WORKER_URL: 'https://worker.example.com',
      KILOCODE_BACKEND_BASE_URL: 'https://backend.example.com',
      KILO_OPENROUTER_BASE: 'https://provider.example.com',
      KILO_SESSION_INGEST_URL: 'https://ingest.example.com',
    } as CredentialGrantPreparation['env'],
    source: {
      userId: 'user-1',
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      kiloToken: 'eyJhbGciOiJub25lIn0.eyJydW50aW1lQXV0aG9yaXphdGlvbiI6eyJpZCI6InJhXzEifX0.c2ln',
      networkSecrets: snapshot,
    },
    sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    sandboxId,
    provider: 'aws-ec2',
    outboundContainerId: 'outbound-1',
    containmentEnabled: true,
    scopeId: 'workspace-1',
    directory: '/workspace/test',
    payload: {},
    networkSecrets: mintNetworkSecretGrants(sandboxId, snapshot, []),
    now,
  };
  const { grant } = await prepareCredentialGrant(preparation);
  const context = {
    sandboxId,
    ownerId: 'user-1',
    provider: 'aws-ec2' as const,
    containmentEnabled: true,
    allocation: { active: true, allocationId: 'allocation-1', providerRef: 'aws-ec2/ref' },
    outboundContainerId: 'outbound-1',
    grants: [grant],
    liveMemberIds: [preparation.sessionId],
    identityBinding: 'binding',
    available: true,
    audit: false,
    allowlist: policy.allowlist,
    ec2: { config: { installation: policy.installation ?? installation } },
  };
  let failure: Error | undefined;
  const identity = {
    now: () => now,
    accepted: async <T>(_proof: unknown, operation: (value: typeof context) => Promise<T>) => {
      if (failure) throw failure;
      return operation(context);
    },
  };
  const admit = (credential: string, url = 'https://api.example.com/v1') =>
    admitAwsNetworkSecret(
      {
        identity: identity as never,
        memberIds: sessionScmMemberIds,
        excludedUrls: ['https://worker.example.com'],
      },
      proof,
      { credential, url, method: 'POST' }
    );
  return {
    alias: grant.networkSecrets?.[0]?.alias ?? '',
    admit,
    fail: (error: Error) => (failure = error),
  };
}

describe('EC2 network secret admission', () => {
  it('returns the parameter version for a live grant and never a value', async () => {
    const f = await fixture();
    await expect(f.admit(f.alias)).resolves.toEqual({
      kind: 'resolved',
      secret: {
        key: 'SERVICE_TOKEN',
        allowedHosts: ['api.example.com'],
        locations: ['header'],
        aws: ref,
      },
    });
    await expect(f.admit(f.alias, 'https://other.example.com/')).resolves.toEqual({
      kind: 'denied',
      key: 'SERVICE_TOKEN',
      reason: 'host_mismatch',
    });
  });

  it('refuses an alias of another sandbox, another stack, or a Worker envelope', async () => {
    const f = await fixture();
    await expect(f.admit(createControlPlaneCredential('ses-fedcba', 'secret'))).resolves.toEqual({
      kind: 'unknown',
    });
    await expect(f.admit(createControlPlaneCredential(sandboxId, 'secret'))).resolves.toEqual({
      kind: 'unknown',
    });
    const otherStack = await fixture(undefined, {
      installation: '1c8e2d0f-3a5b-4d9c-8f2e-4b6a8d0c2e3f',
    });
    await expect(otherStack.admit(otherStack.alias)).resolves.toEqual({ kind: 'unknown' });
    // A Worker envelope never reaches an EC2 grant.
    await expect(
      fixture({
        envelope: {
          encryptedData: 'a',
          encryptedDEK: 'b',
          algorithm: 'rsa-aes-256-gcm',
          version: 1,
        },
      })
    ).rejects.toThrow('These network secrets are stored by Kilo.');
  });

  it('applies the egress allowlist and reports a lost identity as retryable', async () => {
    const restricted = await fixture(undefined, { allowlist: ['other.example.com'] });
    await expect(restricted.admit(restricted.alias)).resolves.toEqual({
      kind: 'denied',
      key: 'SERVICE_TOKEN',
      reason: 'policy_denied',
    });
    const f = await fixture();
    f.fail(new AwsEgressAdmissionError(503, 'egress_unavailable'));
    await expect(f.admit(f.alias)).resolves.toEqual({ kind: 'unavailable', retryable: true });
    f.fail(new AwsEgressAdmissionError(403, 'allocation_unavailable'));
    await expect(f.admit(f.alias)).resolves.toEqual({ kind: 'unknown' });
  });
});
