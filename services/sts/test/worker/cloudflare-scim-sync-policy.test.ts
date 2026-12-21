import { describe, expect, it } from 'vitest';
import { resolveWorkloadSecrets, type FolderCopy } from '../../src/bundle/resolve';
import { policyIndex } from '../../src/policy';
import { bundleFolder, policyFileProblems } from '../../src/policy/schema';
import { SCIM_SYNC_WORKER_NAME } from '../../../scim-sync/src/util/constants';

// The cloudflare-scim-sync Worker holds its own WorkOS API key, distinct from the shared Web/UTS
// key in /shared, so that name never falls back. The public WORKOS_CLIENT_ID reads from `vars`.
const WORKLOAD = SCIM_SYNC_WORKER_NAME;

describe('shipped cloudflare-scim-sync policy', () => {
  it('keeps WORKOS_API_KEY local to its own folder and never approves a /shared fallback', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    if (policy === null) throw new Error(`${WORKLOAD} is not served in production`);
    expect(policy.secrets).toEqual(['WORKOS_API_KEY']);
    expect(policy.localOnlySecrets).toEqual(['WORKOS_API_KEY']);
    expect(policy.aliases).toBeUndefined();
    expect(policyFileProblems(policy)).toEqual([]);
    expect(bundleFolder(policy)).toEqual({ root: '/workloads', path: `/workloads/${WORKLOAD}` });
    expect(policyIndex.get('development', WORKLOAD)).toBeNull();
  });

  it('serves the API key only from its own row', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    if (policy === null) throw new Error(`${WORKLOAD} is not served in production`);
    const path = bundleFolder(policy).path;
    const shared: FolderCopy = {
      entries: ['WORKOS_API_KEY'].map(name => ({
        path: '/shared',
        name,
        value: `shared:${name}`,
        id: `/shared/${name}`,
        version: 1,
      })),
      refused: [],
    };
    const ownRow = (name: string) => ({
      path,
      name,
      value: `local:${name}`,
      id: `${path}/${name}`,
      version: 1,
    });
    const resolve = (entries: FolderCopy['entries']) =>
      resolveWorkloadSecrets(
        path,
        policy.secrets,
        { entries, refused: [] },
        shared,
        policy.aliases,
        policy.localOnlySecrets
      );

    expect(resolve([ownRow('WORKOS_API_KEY')])).toMatchObject({
      missing: [],
      secrets: {
        WORKOS_API_KEY: { value: 'local:WORKOS_API_KEY', source: 'own' },
      },
    });

    // Without its own row the API key is missing even though /shared holds a same-named row.
    const sharedOnly = resolve([]);
    expect(sharedOnly.secrets).not.toHaveProperty('WORKOS_API_KEY');
    expect(sharedOnly).toMatchObject({ missing: ['WORKOS_API_KEY'] });
  });
});
