import { FAKE_DOWNLOADED_RUNTIME_ENV } from './fake-runtime-env.js';
export { FAKE_DOWNLOADED_RUNTIME_ENV } from './fake-runtime-env.js';

/** Decoded-only fixture; authorization verification is covered by the runtime-proxy suite. */
export const FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN =
  'eyJhbGciOiJub25lIn0.eyJydW50aW1lQXV0aG9yaXphdGlvbiI6eyJpZCI6InJhXzEifX0.c2ln';

import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';

/**
 * Shared fakes for the B3 credential tests. The git-token-service is a service
 * binding the Miniflare Worker test runtime does not provide, so capability
 * issuance is faked here; each call returns a distinct credential so tests can
 * observe fresh selection. `SANDBOX_CONTAINERS` is the native Durable Object
 * namespace the outbound-container-id derivation needs; the test worker
 * deliberately does not boot the container-backed Sandbox DO, so a
 * namespace-shaped stand-in that only implements `idFromName` is used.
 */
export type FakeGitSigning = {
  authorizationId: string;
  connectionGeneration: string;
  signingKeyVersion: number;
  publicKey: string;
  email: string;
};

export type FakeCredentialBroker = {
  githubIssued: () => number;
  /** The repository each GitHub capability was issued for, by capability. */
  githubCapabilityRepositories: () => ReadonlyMap<string, string>;
  issueGitHubSessionCapability: (params?: { githubRepo?: string }) => Promise<{
    success: true;
    capability: string;
    installationId: number;
    accountLogin: string;
    appType: 'standard' | 'lite';
    source: 'user' | 'installation';
    gitAuthor: { name: string; email: string };
    gitSigning?: FakeGitSigning;
  }>;
};

export type FakeCredentialBrokerOptions = {
  /** A personal authorization is what carries a personal signing identity. */
  source?: 'user' | 'installation';
  gitSigning?: FakeGitSigning;
};

export function createFakeCredentialBroker(
  appType: 'standard' | 'lite' = 'standard',
  options: FakeCredentialBrokerOptions = {}
): FakeCredentialBroker {
  let githubIssued = 0;
  const repositories = new Map<string, string>();
  return {
    githubIssued: () => githubIssued,
    githubCapabilityRepositories: () => repositories,
    async issueGitHubSessionCapability(params) {
      githubIssued += 1;
      const capability = `kgh2.${githubIssued}`;
      if (params?.githubRepo) repositories.set(capability, params.githubRepo);
      return {
        success: true as const,
        capability,
        installationId: 1,
        accountLogin: 'acme',
        appType,
        source: options.source ?? 'installation',
        gitAuthor: { name: 'user-1', email: 'user-1@users.noreply.github.com' },
        ...(options.gitSigning === undefined ? {} : { gitSigning: options.gitSigning }),
      };
    },
  };
}

export const FAKE_SANDBOX_CONTAINERS_NAMESPACE = {
  idFromName: (name: string) => ({ toString: () => `oc_${name}` }),
};

/**
 * Kept for suites restored before the native namespace rename; new code should
 * use {@link FAKE_SANDBOX_CONTAINERS_NAMESPACE}.
 */
export const FAKE_SANDBOX_CONTAINMENT_NAMESPACE = FAKE_SANDBOX_CONTAINERS_NAMESPACE;

export function fakeOutboundContainerId(logicalSandboxId: string): string {
  return FAKE_SANDBOX_CONTAINERS_NAMESPACE.idFromName(logicalSandboxId).toString();
}

/** The origin proof added by platform egress for one sandbox. */
export async function fakeRuntimeProxyOrigin(
  sandboxId: string,
  provider: 'vercel' | 'cloudflare-containers'
): Promise<string> {
  const { env } = await import('cloudflare:test');
  const { runtimeProxyOriginProof } =
    await import('../../../src/runtime-credential-proxy-origin.js');
  const outboundId = provider === 'vercel' ? sandboxId : fakeOutboundContainerId(sandboxId);
  const proof = await runtimeProxyOriginProof(env, outboundId);
  if (proof === null) throw new Error('NEXTAUTH_SECRET is not configured');
  return proof;
}

/**
 * Installs the fakes a Sandbox DO fixture needs: the credential bindings the
 * fake-provider suite has no binding for, and a current organization membership
 * for the gate on organization-attributed grant issuance (the suite has no
 * Postgres binding). A suite that exercises a denial replaces
 * `organizationMembershipFor` afterwards.
 */
export function installFakeSandboxEnv(
  instance: Pick<SandboxControlV2, 'env' | 'organizationMembershipFor'>,
  broker: FakeCredentialBroker,
  extra: Record<string, unknown> = {}
): void {
  Object.assign(instance.env as object, {
    GIT_TOKEN_SERVICE: broker,
    SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
    WORKER_URL: 'https://worker.example.com',
    ...FAKE_DOWNLOADED_RUNTIME_ENV,
    ...extra,
  });
  instance.organizationMembershipFor = async () => true;
}
