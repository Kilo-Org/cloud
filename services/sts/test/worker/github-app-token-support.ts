import { runInDurableObject } from 'cloudflare:test';
import { getGithubAppTokenStub } from '../../src/dos/stubs';
import { config, env } from './test-env';

export function sealedCount(state: DurableObjectState): number {
  const sql = state.storage.sql
    .exec<{ count: number }>(
      'SELECT count(*) AS count FROM github_app_token WHERE sealed_token IS NOT NULL'
    )
    .one().count;
  const legacy = [...state.storage.kv.list({ prefix: 'github-token-revoke:' })].length;
  return sql + legacy;
}

/** Replaces the canonical sealed revocation rows with `count` ordered copies (slots 1..count). */
export async function replicateSealedRevocation(count: number): Promise<void> {
  await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
    const row = state.storage.sql
      .exec<Record<string, string | number | null>>(
        'SELECT workload, run_id, run_attempt, installation, repositories, permissions, state, created_at, expires_at, policy_identity_digest, sealed_token FROM github_app_token WHERE sealed_token IS NOT NULL LIMIT 1'
      )
      .toArray()[0];
    if (row === undefined) throw new Error('no sealed entry');
    state.storage.sql.exec('DELETE FROM github_app_token');
    for (let index = 0; index < count; index += 1) {
      state.storage.sql.exec(
        `INSERT INTO github_app_token (slot, workload, run_id, run_attempt, installation, repositories, permissions, state, created_at, expires_at, policy_identity_digest, sealed_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        index + 1,
        row.workload ?? null,
        row.run_id ?? null,
        row.run_attempt ?? null,
        row.installation ?? null,
        row.repositories ?? null,
        row.permissions ?? null,
        row.state ?? null,
        row.created_at ?? null,
        row.expires_at ?? null,
        row.policy_identity_digest ?? null,
        row.sealed_token ?? null
      );
    }
  });
}

export type LegacySealedRevocation = {
  sealed: { iv: string; ciphertext: string };
  workload: string;
  policyIdentityDigest: string | null;
  installation: string;
  repositories: string[];
  permissions: Record<string, 'read' | 'write'>;
  expiresAt: number;
};

/**
 * Reads the minted sealed token into its legacy KV sidecar shape and clears the
 * canonical column, modelling a pre-deploy object for fallback tests.
 */
export function extractLegacySealedRevocation(state: DurableObjectState): LegacySealedRevocation {
  const row = state.storage.sql
    .exec<Record<string, string | number | null>>(
      'SELECT workload, policy_identity_digest, installation, repositories, permissions, expires_at, sealed_token FROM github_app_token WHERE sealed_token IS NOT NULL LIMIT 1'
    )
    .toArray()[0];
  if (row === undefined) throw new Error('no sealed row');
  const legacy = {
    sealed: JSON.parse(String(row.sealed_token)) as { iv: string; ciphertext: string },
    workload: String(row.workload),
    policyIdentityDigest: row.policy_identity_digest as string | null,
    installation: String(row.installation),
    repositories: JSON.parse(String(row.repositories)) as string[],
    permissions: JSON.parse(String(row.permissions)) as Record<string, 'read' | 'write'>,
    expiresAt: Number(row.expires_at),
  };
  state.storage.sql.exec(
    'UPDATE github_app_token SET sealed_token = NULL WHERE sealed_token IS NOT NULL'
  );
  return legacy;
}
