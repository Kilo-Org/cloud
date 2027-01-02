import { runInDurableObject } from 'cloudflare:test';

const AUDIT_TABLES = ['audit_event', 'audit_watermark', 'audit_prune'];

/**
 * Durable Object storage in this pool's worker is shared by every test in a file, so each test
 * starts from an empty object: the tables are cleared, the alarm removed, and the instance
 * aborted so in-memory caches (keys, the manager token) start empty too. Only test code
 * touches SQL directly.
 */
async function resetObject(
  stub: DurableObjectStub,
  tables: string[],
  keys: string[] = []
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    if (keys.length > 0) await state.storage.delete(keys);
    for (const table of [...tables, ...AUDIT_TABLES]) {
      state.storage.sql.exec(`DELETE FROM ${table}`);
    }
    state.storage.sql.exec(`DELETE FROM sqlite_sequence WHERE name = 'audit_event'`);
    await state.storage.deleteAlarm();
  });
  await runInDurableObject(stub, (_instance, state) => state.abort('test reset')).catch(
    () => undefined
  );
}

export async function resetBundleObject(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const keys = [...state.storage.kv.list({ prefix: 'revalidation-audit:' })].map(([key]) => key);
    if (keys.length > 0) await state.storage.delete(keys);
  });
  await resetObject(
    stub,
    ['bundle', 'bundle_delivered_key'],
    [
      'bundle-keys',
      'bundle-fill-id',
      'bundle-generation',
      'retained_since',
      'producer_last_event_at',
      'bundle-delivered-key-index-v1-through-seq',
      'audit-relay-next-at',
      'delivered-key-backfill-pending',
    ]
  );
}

/** The webhook secret is kept: tests read it from storage when they sign a webhook. */
export async function resetRefresherObject(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    for (const prefix of [
      'manager-fill:',
      'manager-folder-sidecar-v1:',
      'manager-empty-bundle-pushed:',
      'manager-known-workload:',
    ]) {
      for (const [key] of state.storage.kv.list({ prefix })) {
        state.storage.kv.delete(key);
      }
    }
  });
  await resetObject(
    stub,
    ['manager_folder', 'policy_state', 'refresher_state'],
    [
      'refresher-seal-key',
      'policy-aliases-v1',
      'manager-generation',
      'manager-known-workloads-since',
    ]
  );
}

export async function resetDenialObject(stub: DurableObjectStub): Promise<void> {
  await resetObject(stub, ['denial_window']);
}

/** The approval ledger clears whole, so the per-requester active cap starts every test empty. */
export async function resetSecretCrudObject(stub: DurableObjectStub): Promise<void> {
  await resetObject(stub, [
    'secret_change_requests',
    'approval_challenges',
    'used_staff_jtis',
    'secret_crud_audit_keys',
  ]);
}

/** The key ring goes too, so each test starts from a signer that has never generated a key. */
export async function resetTokenSignerObject(stub: DurableObjectStub): Promise<void> {
  await resetObject(stub, [], ['token-key-ring', 'audit-relay-next-at', 'token-key-tombstones']);
}

/** The key-set object has no tables: its documents and alarm go, then the instance. */
export async function resetTokenKeySetObject(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const documents = await state.storage.list({ prefix: 'token-key-set:' });
    await state.storage.delete([...documents.keys()]);
    const snapshotKeys = await state.storage.list({ prefix: 'snapshot-signing-key:' });
    await state.storage.delete([...snapshotKeys.keys()]);
    const jwksSnapshots = await state.storage.list({ prefix: 'jwks-snapshot:' });
    await state.storage.delete([...jwksSnapshots.keys()]);
    await state.storage.deleteAlarm();
  });
  await runInDurableObject(stub, (_instance, state) => state.abort('test reset')).catch(
    () => undefined
  );
}

/** The aborted instance also forgets its app key and installation, and its manager access token. */
export async function resetGithubAppTokenObject(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    for (const [key] of state.storage.kv.list({ prefix: 'github-app-installation-v1:' })) {
      state.storage.kv.delete(key);
    }
    for (const [key] of state.storage.kv.list({ prefix: 'github-token-revoke:' })) {
      state.storage.kv.delete(key);
    }
    state.storage.kv.delete('github-token-seal-key');
    state.storage.kv.delete('github-token-revoke-cursor');
    state.storage.kv.delete('github-token-revoke-backoff');
  });
  await resetObject(stub, ['github_app_token']);
}

/** The aborted instance also forgets cached direct-mode issuer passwords and manager tokens. */
export async function resetDbMigrationLeaseObject(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const keys = [...state.storage.kv.list({ prefix: 'db-migration-lease:' })].map(([key]) => key);
    if (keys.length > 0) await state.storage.delete(keys);
  });
  await resetObject(stub, ['db_migration_lease']);
}

/** The aborted instance also forgets its minting credential and manager access token. */
export async function resetDeployTokenObject(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    for (const prefix of [
      'slot_routes_by_script:',
      'slot_grant_fingerprint:',
      'slot_identity_digest:',
    ]) {
      for (const [key] of state.storage.kv.list({ prefix })) {
        state.storage.kv.delete(key);
      }
    }
    state.storage.kv.delete('window_check_script_baseline');
    state.storage.kv.delete('window_check_custom_domains');
    state.storage.kv.delete('window_check_script_evidence_cursor');
    state.storage.kv.delete('window_check_route_evidence_cursor');
    state.storage.kv.delete('window_check_domain_evidence_cursor');
    state.storage.kv.delete('cloudflare_hold_until');
    state.storage.kv.delete('cloudflare_create_hold_until');
  });
  await resetObject(stub, [
    'deploy_token',
    'deploy_token_sweep',
    'deploy_token_sweep_retry',
    'deploy_token_credential_hold',
    'deploy_token_route_zone',
    'deploy_token_route',
  ]);
}
