import { describe, expect, it, vi } from 'vitest';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import { EC2_TEST_CONFIG } from '../../test/fixtures/aws-ec2.js';
import { awsEc2Ref, type AwsEc2Workspace } from '../sandbox-control/aws-ec2-lifecycle.js';
import type { Env } from '../types.js';
import { answerStackProxyRequest } from '../aws-stack-proxy/stack-proxy-requests.js';
import type { AwsEgressProof } from '../egress/aws-egress-identity.js';
import type { AwsScmAdmission } from '../egress/aws-scm-admission.js';
import {
  createAwsBuildEgressAdmission,
  type AwsBuildEgressContext,
} from './aws-egress-admission.js';
import {
  awsBuildOutboundContainerId,
  issueBuildScmGrant,
  type BuildScmGrant,
} from './scm-credentials.js';

const time = 1_800_000_000_000;
const release = 'https://gitlab.com/gitlab-org/cli/-/releases/v1.124.0/downloads/glab.deb';
const publicDownloadHeaders: [string, string][] = [
  ['cookie', ''],
  ['job-token', ''],
  ['deploy-token', ''],
  ['x-gitlab-static-object-token', ''],
  ['x-http-method-override', ''],
  ['x-http-method', ''],
  ['x-method-override', ''],
];
const methodOverrideClearingHeaders: [string, string][] = [
  ['x-http-method-override', ''],
  ['x-http-method', ''],
  ['x-method-override', ''],
];

function buildContext(grant: BuildScmGrant, allowlist?: readonly string[]): AwsBuildEgressContext {
  const workspace: AwsEc2Workspace = {
    sandboxId: grant.sandboxId,
    config: EC2_TEST_CONFIG,
    generation: '44444444-4444-4444-8444-444444444444',
    createdForAllocation: grant.allocationId,
    phase: 'active',
    instanceId: 'i-0123456789abcdef0',
    allocation: { id: grant.allocationId, startedAt: grant.preparedAt, granted: true },
  };
  return {
    environmentId: grant.environmentId,
    buildId: grant.buildId,
    actorUserId: grant.userId,
    sandboxId: grant.sandboxId,
    ownerId: grant.userId,
    provider: 'aws-ec2',
    containmentEnabled: true,
    available: true,
    byoc: { userId: grant.userId, credentialId: '11111111-1111-4111-8111-111111111111' },
    ec2: workspace,
    allocation: {
      active: true,
      allocationId: grant.allocationId,
      providerRef: awsEc2Ref(workspace),
    },
    outboundContainerId: grant.outboundContainerId,
    grants: [grant],
    liveMemberIds: [grant.buildId],
    ...(grant.orgId === undefined ? {} : { organizationId: grant.orgId }),
    identityBinding: 'unused',
    ...(allowlist === undefined ? {} : { allowlist }),
    // Build input stores no audit setting, so build egress is not audited.
    audit: false,
  };
}

async function fixture(options: { allowlist?: readonly string[]; url?: string } = {}) {
  const env = {
    GIT_TOKEN_SERVICE: {
      issueGitHubSessionCapability: vi.fn(async () => ({
        success: true as const,
        capability: 'kgh2.synthetic-build',
        source: 'installation' as const,
        installationId: '123',
        appType: 'standard' as const,
      })),
    },
  } as unknown as Env;
  const owner = {
    environmentId: '22222222-2222-4222-8222-222222222222',
    buildId: '33333333-3333-4333-8333-333333333333',
    allocationId: '55555555-5555-4555-8555-555555555555',
    sandboxId: 'sbx-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    userId: 'user-1',
    orgId: '66666666-6666-4666-8666-666666666666',
  };
  const grant = await issueBuildScmGrant({
    env,
    provider: 'aws-ec2',
    owner,
    outboundContainerId: awsBuildOutboundContainerId({ ...owner, provider: 'aws-ec2' }),
    members: [
      {
        identity: { platform: 'github', repoFullName: 'acme/repo' },
        repoFullName: 'acme/repo',
        leaf: 'repo',
      },
    ],
    now: time,
    deadlineAt: time + 3_600_000,
  });
  const context = buildContext(grant, options.allowlist);
  const proof: AwsEgressProof = {
    instanceId: 'i-0123456789abcdef0',
    allocationId: grant.allocationId,
  };
  const admission = createAwsBuildEgressAdmission({
    env,
    serial: operation => operation(),
    readContext: async () => structuredClone(context),
    resolve: async ({ grant: current }) => ({
      grant: current,
      credential: current.scm.capability!.credential,
    }),
    persist: () => {},
    resolveEc2Configuration: async () => EC2_TEST_CONFIG,
    now: () => time,
  });
  const admitScm = vi.fn((receivedProof: AwsEgressProof, request: AwsScmAdmission) =>
    admission.admitScm(receivedProof, request)
  );
  const proxyEnv = {
    ENVIRONMENT_BUILD: {
      getByName: () => ({
        admitAwsBuildScm: (
          _environmentId: string,
          _buildId: string,
          receivedProof: AwsEgressProof,
          request: AwsScmAdmission
        ) => admitScm(receivedProof, request),
      }),
    },
  } as unknown as Env;
  const proxyGrant: AwsStackProxyGrant = {
    address: '10.0.0.10',
    instanceId: proof.instanceId,
    sandboxId: grant.sandboxId,
    allocationId: grant.allocationId,
    allocationRef: 'aws-ec2/reference',
    audit: false,
    interceptedHosts: ['gitlab.com', 'github.com'],
    build: { environmentId: grant.environmentId, buildId: grant.buildId },
  };
  const message = {
    type: 'scm' as const,
    id: crypto.randomUUID(),
    sandboxId: grant.sandboxId,
    allocationId: grant.allocationId,
    method: 'GET' as const,
    url: options.url ?? release,
    headers: [] as [],
  };
  return { proxyEnv, proxyGrant, message, proof, admit: admission.admitScm, admitScm };
}

describe('AWS build egress admission for public SCM downloads', () => {
  const request = (url: string) => ({
    target: { url, method: 'GET' },
    authorization: {},
  });

  it('forwards a header-free GET to a standard SCM host outside the repository grant', async () => {
    const h = await fixture();
    expect(await answerStackProxyRequest(h.proxyEnv, h.proxyGrant, h.message)).toEqual({
      type: 'scm_result',
      id: h.message.id,
      result: { kind: 'forward', headers: publicDownloadHeaders },
    });
    expect(h.admitScm).toHaveBeenCalledExactlyOnceWith(h.proof, request(release));
    expect(await h.admit(h.proof, request(release))).toEqual({
      ok: true,
      authority: { type: 'unmanaged', exception: 'public-scm-download' },
    });
  });

  it.each([
    'https://github.com/cli/cli/releases/download/v2.103.3/gh_2.103.3_linux_amd64.tar.gz',
    'https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-linux-x64.zip',
  ])('forwards the grant-backed download %s with its original headers', async url => {
    const h = await fixture({ url });
    expect(await answerStackProxyRequest(h.proxyEnv, h.proxyGrant, h.message)).toEqual({
      type: 'scm_result',
      id: h.message.id,
      result: { kind: 'forward', headers: methodOverrideClearingHeaders },
    });
    expect(await h.admit(h.proof, request(url))).toEqual({
      ok: true,
      authority: { type: 'unmanaged' },
    });
  });

  it.each(['private_token', 'feed_token', 'rss_token'])(
    'denies a request with a %s credential query parameter',
    async name => {
      const h = await fixture({ url: `${release}?${name}=synthetic` });
      expect(await answerStackProxyRequest(h.proxyEnv, h.proxyGrant, h.message)).toEqual({
        type: 'scm_result',
        id: h.message.id,
        result: { kind: 'deny', status: 403 },
      });
      expect(h.admitScm).toHaveBeenCalledOnce();
    }
  );

  it('denies the same request when the egress allowlist excludes the host', async () => {
    const h = await fixture({ allowlist: ['nodejs.org'] });
    expect(await answerStackProxyRequest(h.proxyEnv, h.proxyGrant, h.message)).toEqual({
      type: 'scm_result',
      id: h.message.id,
      result: { kind: 'deny', status: 403 },
    });
    expect(h.admitScm).toHaveBeenCalledOnce();
  });
});
