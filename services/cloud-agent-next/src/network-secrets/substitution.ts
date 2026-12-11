import {
  substituteNetworkSecrets as substitute,
  type NetworkSecretRouting,
} from '@kilocode/worker-utils/network-secret-substitution';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import { builderNetworkSecretEnvironmentId } from './builder-scope.js';

export type {
  NetworkSecretAudit,
  NetworkSecretRouting,
} from '@kilocode/worker-utils/network-secret-substitution';

/** The Cloudflare container path: this Worker issued the placeholders and resolves them itself. */
export function substituteNetworkSecrets(
  request: Request,
  sandbox: { containerId: string },
  resolve: (input: {
    credential: string;
    outboundContainerId: string;
    url: string;
    method: string;
  }) => Promise<unknown>
): Promise<NetworkSecretRouting> {
  return substitute(request, {
    classify(alias) {
      const credential = parseControlPlaneCredential(alias);
      if (credential?.purpose !== 'secret') return null;
      return builderNetworkSecretEnvironmentId(credential.sandboxId) ? 'build' : 'runtime';
    },
    resolve: credential =>
      resolve({
        credential,
        outboundContainerId: sandbox.containerId,
        url: request.url,
        method: request.method,
      }),
  });
}
