import { eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import {
  mintNetworkSecretGrants,
  networkSecretGrantsSchema,
  type NetworkSecretGrant,
} from '../../network-secrets/grants.js';
import { networkSecretSnapshots } from './sqlite-schema.js';
import type { Env } from '../../types.js';
import type { ControlPlaneCredentialSource } from '../../shared/control-plane-protocol.js';
import type { SessionEnvironmentReference } from '../../environment-build/reference.js';
import { networkSecretExcludedUrls } from '../../network-secrets/grants.js';
import { NetworkSecretConfigurationError } from '../../network-secrets/errors.js';

export function networkSecretSnapshot(
  db: Pick<ReturnType<typeof drizzle>, 'select' | 'insert'>,
  input: { scopeId: string; sandboxId: string; secrets: unknown; excludedUrls: readonly string[] }
): NetworkSecretGrant[] {
  const saved = db
    .select()
    .from(networkSecretSnapshots)
    .where(eq(networkSecretSnapshots.scope_id, input.scopeId))
    .get();
  if (saved) {
    try {
      return networkSecretGrantsSchema.parse(JSON.parse(saved.secrets));
    } catch {
      throw new NetworkSecretConfigurationError();
    }
  }
  const secrets = mintNetworkSecretGrants(input.sandboxId, input.secrets, input.excludedUrls);
  db.insert(networkSecretSnapshots)
    .values({ scope_id: input.scopeId, secrets: JSON.stringify(secrets) })
    .run();
  return secrets;
}

// Workspace and route scopes have independent expiry and revocation.
function workspaceSecretScope(workspaceId: string): string {
  return `sandbox-v1/${workspaceId}`;
}

export function replaceWorkspaceNetworkSecretGrants(
  db: ReturnType<typeof drizzle>,
  input: {
    workspaceId: string;
    sandboxId: string;
    secrets: unknown;
    excludedUrls: readonly string[];
  }
): NetworkSecretGrant[] {
  const grants = networkSecretGrantsSchema.parse(
    mintNetworkSecretGrants(input.sandboxId, input.secrets, input.excludedUrls)
  );
  const previous = readWorkspaceNetworkSecretGrants(db, input.workspaceId);
  // Renewal of the same envelope keeps the aliases in the running environment.
  const renewed = grants.map(
    grant =>
      previous.find(
        existing =>
          JSON.stringify({ ...existing, alias: '' }) === JSON.stringify({ ...grant, alias: '' })
      ) ?? grant
  );
  db.insert(networkSecretSnapshots)
    .values({ scope_id: workspaceSecretScope(input.workspaceId), secrets: JSON.stringify(renewed) })
    .onConflictDoUpdate({
      target: networkSecretSnapshots.scope_id,
      set: { secrets: JSON.stringify(renewed) },
    })
    .run();
  return renewed;
}

export function deleteWorkspaceNetworkSecretGrants(
  db: ReturnType<typeof drizzle>,
  workspaceId: string
): void {
  deleteNetworkSecretSnapshot(db, workspaceSecretScope(workspaceId));
}

/** The grants minted for a workspace that has no chat route yet. */
export function readWorkspaceNetworkSecretGrants(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  workspaceId: string
): NetworkSecretGrant[] {
  const saved = db
    .select()
    .from(networkSecretSnapshots)
    .where(eq(networkSecretSnapshots.scope_id, workspaceSecretScope(workspaceId)))
    .get();
  if (saved === undefined) return [];
  try {
    return networkSecretGrantsSchema.parse(JSON.parse(saved.secrets));
  } catch {
    return [];
  }
}

/** The SSM parameters named by every stored snapshot, route and workspace alike. */
export function networkSecretAwsParameters(
  db: Pick<ReturnType<typeof drizzle>, 'select'>
): string[] {
  const parameters = new Set<string>();
  for (const row of db
    .select({ secrets: networkSecretSnapshots.secrets })
    .from(networkSecretSnapshots)
    .all()) {
    try {
      for (const grant of networkSecretGrantsSchema.parse(JSON.parse(row.secrets))) {
        if ('aws' in grant) parameters.add(grant.aws.parameter);
      }
    } catch {
      // A malformed snapshot cannot name a parameter; it keeps no value resolvable.
    }
  }
  return [...parameters];
}

export function deleteNetworkSecretSnapshot(
  db: Pick<ReturnType<typeof drizzle>, 'delete'>,
  scopeId: string
): void {
  db.delete(networkSecretSnapshots).where(eq(networkSecretSnapshots.scope_id, scopeId)).run();
}

/**
 * The hosts every retained chat route snapshot in this sandbox pins, apart from
 * the workspace's own grant. A chat keeps its snapshot across a stop, so the
 * next preparation for its scope reads these grants again.
 */
export function retainedRouteNetworkSecretHosts(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  workspaceId: string
): string[] {
  const workspaceScope = workspaceSecretScope(workspaceId);
  const hosts = new Set<string>();
  for (const row of db
    .select({ scopeId: networkSecretSnapshots.scope_id, secrets: networkSecretSnapshots.secrets })
    .from(networkSecretSnapshots)
    .all()) {
    if (row.scopeId === workspaceScope) continue;
    try {
      for (const grant of networkSecretGrantsSchema.parse(JSON.parse(row.secrets))) {
        for (const host of grant.allowedHosts) hosts.add(host);
      }
    } catch {
      // A malformed snapshot cannot prepare a route, so it pins no host.
    }
  }
  return [...hosts];
}

export function routeNetworkSecretSnapshot(
  db: Pick<ReturnType<typeof drizzle>, 'select' | 'insert'>,
  input: {
    env: Env;
    source: ControlPlaneCredentialSource;
    sandboxId: string;
    sessionId: string;
    environment?: SessionEnvironmentReference | null;
  }
): NetworkSecretGrant[] {
  return networkSecretSnapshot(db, {
    scopeId: input.source.scopeId ?? input.sessionId,
    sandboxId: input.sandboxId,
    secrets: input.source.networkSecrets,
    excludedUrls:
      Object.keys(input.source.networkSecrets ?? {}).length === 0
        ? []
        : networkSecretExcludedUrls(
            input.env,
            input.source,
            (input.environment?.repositories ?? []).flatMap(repository =>
              repository.identity.platform === 'gitlab' ? [repository.identity.cloneUrl] : []
            )
          ),
  });
}
