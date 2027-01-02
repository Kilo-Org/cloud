import {
  substituteNetworkSecrets as substitute,
  type NetworkSecretBatchResolution,
  type NetworkSecretRouting,
} from '@kilocode/worker-utils/network-secret-substitution';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import { builderCredentialEnvironmentId } from './builder-scope.js';
import type { OutboundCredentialTarget } from '../sandbox-control/resolve-outbound-credential.js';

export type {
  NetworkSecretAudit,
  NetworkSecretRouting,
} from '@kilocode/worker-utils/network-secret-substitution';

/** The Cloudflare container path: this Worker issued the placeholders and resolves them itself. */
export function substituteNetworkSecrets(
  request: Request,
  sandbox: { containerId: string; credentialTarget?: OutboundCredentialTarget },
  resolve: (input: {
    credential: string;
    outboundContainerId: string;
    url: string;
    method: string;
    credentialTarget?: OutboundCredentialTarget;
  }) => Promise<unknown>,
  resolveBatch?: (input: {
    credentials: readonly string[];
    outboundContainerId: string;
    url: string;
    method: string;
    credentialTarget?: OutboundCredentialTarget;
  }) => Promise<readonly NetworkSecretBatchResolution[]>
): Promise<NetworkSecretRouting> {
  const routing = {
    outboundContainerId: sandbox.containerId,
    url: request.url,
    method: request.method,
    ...(sandbox.credentialTarget === undefined
      ? {}
      : { credentialTarget: sandbox.credentialTarget }),
  };
  return substitute(request, {
    classify(alias) {
      const credential = parseControlPlaneCredential(alias);
      if (credential?.purpose !== 'secret') return null;
      return builderCredentialEnvironmentId(credential.sandboxId) ? 'build' : 'runtime';
    },
    resolve: credential => resolve({ credential, ...routing }),
    ...(resolveBatch === undefined
      ? {}
      : { resolveBatch: credentials => resolveBatch({ credentials, ...routing }) }),
  });
}
