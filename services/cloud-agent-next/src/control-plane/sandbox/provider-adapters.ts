import type { SandboxBillingInput } from '../../container-usage-context.js';
import {
  createByocVercelProviderAdapter,
  unavailableVercelProviderAdapter,
  type ByocVercelSource,
} from '../../byoc/vercel-provider.js';
import { createCloudflareContainersProviderAdapter } from '../../sandbox-control/cloudflare-containers-provider.js';
import type { CredentialContainmentRequirements } from '../../sandbox-control/credential-containment.js';
import {
  ProviderCreationError,
  type ProviderAdapter,
  type SandboxProviderConfiguration,
} from '../../sandbox-control/provider.js';
import { createRetiredCloudflareProviderAdapter } from '../../sandbox-control/retired-cloudflare-provider.js';
import type { SessionCredentialGrant } from '../../sandbox-control/session-credentials.js';
import type { SandboxContainers } from '../../sandbox-containers/SandboxContainers.js';
import type { VercelProviderLocator } from '../../sandbox-control/vercel-provider.js';
import type { SandboxKind } from '../../sandbox-placement.js';
import type { AgentSandboxProvider, Env } from '../../types.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { createByocAwsEc2ProviderAdapter } from '../../byoc/aws-ec2-provider.js';
import { awsEc2WorkspaceStorage } from './aws-ec2-storage.js';

/**
 * The provider registry for adapter construction. Provider facts are in
 * `PROVIDER_DESCRIPTORS` (`src/shared/sandbox-provider.ts`) and feature
 * support is in the worker-utils capability table. A new provider adds one
 * `case` here; the exhaustive `switch` does not compile without it.
 */

export type StoredProviderPin = {
  byoc?: ByocVercelSource;
  provider: AgentSandboxProvider;
  allocationName: string | null;
  configuration: SandboxProviderConfiguration | null;
  locator: VercelProviderLocator | null;
  billing: SandboxBillingInput | null;
  containment: CredentialContainmentRequirements | null;
  /** Stored kind of a placed key. Legacy prefixed keys have none. */
  sandboxKind?: SandboxKind;
  egressAllowlist?: string[];
  egressAudit?: boolean;
  /** EC2 only: the hosts whose TLS the stack proxy terminates to replace network secrets. */
  networkSecretHosts?: string[];
};

/** What an adapter needs from the Sandbox DO that owns the pin. */
export type ProviderAdapterDeps = {
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  sandboxId: string;
  persistRuntimeLocator: (allocationName: string, locator: VercelProviderLocator) => Promise<void>;
  readContainedGrants: () => Promise<readonly SessionCredentialGrant[]>;
  readAcceptedRuntimeProxyHandles: () => Promise<ReadonlyMap<string, readonly string[]>>;
  getSandboxContainer: (id: string) => DurableObjectStub<SandboxContainers>;
  operationStorage: Parameters<typeof awsEc2WorkspaceStorage>[0];
  /**
   * Serializes AWS EC2 workspace storage operations for this sandbox. Every
   * adapter the object builds shares the storage, so it must share the lock.
   * Required: a caller that omits it would fall back to per-adapter locks and
   * reintroduce the reserve/teardown interleaving.
   */
  serializeWorkspaceStorage: <T>(run: () => Promise<T>) => Promise<T>;
};

export function createProviderAdapter(
  pin: StoredProviderPin,
  deps: ProviderAdapterDeps
): ProviderAdapter {
  const allocationName = pin.allocationName ?? deps.sandboxId;
  switch (pin.provider) {
    case 'aws-ec2': {
      if (!pin.byoc) throw new ProviderCreationError('invalid_configuration');
      return createByocAwsEc2ProviderAdapter({
        env: deps.env,
        ctx: deps.ctx,
        source: pin.byoc,
        sandboxId: deps.sandboxId,
        ...(pin.configuration?.provider === 'aws-ec2' && pin.configuration.instanceType
          ? { instanceType: pin.configuration.instanceType }
          : {}),
        storage: awsEc2WorkspaceStorage(deps.operationStorage),
        serialize: deps.serializeWorkspaceStorage,
        egress: {
          ...(pin.egressAllowlist === undefined ? {} : { allowlist: pin.egressAllowlist }),
          audit: pin.egressAudit === true,
          ...(pin.networkSecretHosts ? { networkSecretHosts: pin.networkSecretHosts } : {}),
        },
      });
    }
    case 'vercel': {
      const resources =
        pin.configuration?.provider === 'vercel' ? pin.configuration.resources : undefined;
      if (pin.byoc) {
        return createByocVercelProviderAdapter({
          env: deps.env,
          ctx: deps.ctx,
          source: pin.byoc,
          sandboxName: allocationName,
          resources,
          locator: pin.locator,
          persistRuntimeLocator: locator => deps.persistRuntimeLocator(allocationName, locator),
          readContainedGrants: deps.readContainedGrants,
          readAcceptedRuntimeProxyHandles: deps.readAcceptedRuntimeProxyHandles,
          ...(pin.egressAllowlist === undefined
            ? {}
            : {
                restrictedEgress: {
                  allowlist: pin.egressAllowlist,
                  logicalSandboxId: deps.sandboxId,
                },
              }),
        });
      }
      return unavailableVercelProviderAdapter();
    }
    case 'cloudflare-containers': {
      const instance =
        pin.configuration?.provider === 'cloudflare-containers'
          ? pin.configuration.instance
          : undefined;
      return createCloudflareContainersProviderAdapter({
        logicalSandboxId: deps.sandboxId,
        allocationName,
        ...(instance === undefined ? {} : { instance }),
        ...(pin.egressAllowlist === undefined ? {} : { egressAllowlist: pin.egressAllowlist }),
        ...(pin.egressAudit === true ? { egressAudit: true } : {}),
        getContainer: deps.getSandboxContainer,
      });
    }
    case 'cloudflare':
      return createRetiredCloudflareProviderAdapter();
    default: {
      void (pin.provider satisfies never);
      throw new ProviderCreationError('invalid_configuration');
    }
  }
}
