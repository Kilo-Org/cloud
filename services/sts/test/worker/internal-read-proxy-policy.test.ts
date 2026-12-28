import { describe, expect, it } from 'vitest';
import {
  acceptFolderRead,
  resolveWorkloadSecrets,
  sharedReferenceTargets,
  type FolderCopy,
} from '../../src/bundle/resolve';
import { policyIndex } from '../../src/policy';
import { bundleFolder, policyFileProblems } from '../../src/policy/schema';

const PATH = '/workloads/internal-read-proxy';

const SECRETS = [
  'IRP_AXIOM_QUERY_TOKEN',
  'IRP_SENTRY_READ_TOKEN',
  'IRP_POSTHOG_READ_TOKEN',
  'IRP_R2_ACCESS_KEY_ID',
  'IRP_R2_SECRET_ACCESS_KEY',
  'IRP_CF_AE_READ_TOKEN',
  'IRP_CF_BILLING_READ_TOKEN',
  'IRP_CF_PPROF_READ_TOKEN',
  'IRP_VERCEL_BILLING_TOKEN',
  'IRP_AWS_COST_ACCESS_KEY_ID',
  'IRP_AWS_COST_SECRET_ACCESS_KEY',
  'IRP_AXIOM_AUDIT_READ_TOKEN',
  'IRP_PYLON_READ_TOKEN',
  'IRP_DO_RPC_HMAC_KEY',
  'IRP_DO_RPC_HMAC_KEY_PREVIOUS',
];

const ALIASES = { IRP_PYLON_READ_TOKEN: 'PYLON_API_KEY' } as const;

function row(path: string, name: string, value: string) {
  return { path, name, value, id: `${path}/${name}`, version: 1 };
}

function sharedFolder(): FolderCopy {
  return {
    entries: [
      row('/shared', 'PYLON_API_KEY', 'shared-pylon-key'),
      row('/shared', 'IRP_PYLON_READ_TOKEN', 'shared-irp-pylon-fallback'),
      row('/shared', 'IRP_AXIOM_QUERY_TOKEN', 'shared-axiom-token'),
    ],
    refused: [],
  };
}

function productionPolicy() {
  const policy = policyIndex.get('production', 'internal-read-proxy');
  if (policy === null) throw new Error('internal-read-proxy is not served in production');
  return policy;
}

function accept(entries: FolderCopy['entries'], aliases = productionPolicy().aliases) {
  return acceptFolderRead(
    entries,
    null,
    'production',
    sharedReferenceTargets(sharedFolder()),
    new Map([[PATH, aliases ?? {}]])
  );
}

function resolve(own: FolderCopy, names: readonly string[] = SECRETS) {
  const aliases = productionPolicy().aliases;
  return resolveWorkloadSecrets(
    PATH,
    names,
    own,
    sharedFolder(),
    aliases,
    productionPolicy().localOnlySecrets
  );
}

describe('shipped internal-read-proxy policy', () => {
  it('grants the runtime secrets over a worker binding in production, approving only the Pylon alias', () => {
    const policy = policyIndex.get('production', 'internal-read-proxy');
    expect(policy).toEqual({
      workload: 'internal-read-proxy',
      environments: ['production'],
      identity: { kind: 'worker-binding' },
      secrets: SECRETS,
      audiences: ['web', 'uts-feed'],
      scopes: ['web:internal-read-proxy.eligibility.read', 'uts-feed:revocation.read'],
      dynamic: [],
      environmentGrants: {},
      aliases: ALIASES,
    });
    if (policy === null) throw new Error('expected the internal-read-proxy policy');
    expect(policyFileProblems(policy)).toEqual([]);
    expect(bundleFolder(policy)).toEqual({
      root: '/workloads',
      path: '/workloads/internal-read-proxy',
    });
  });

  it('is not served in development', () => {
    expect(policyIndex.get('development', 'internal-read-proxy')).toBeNull();
  });

  it('serves a plain own IRP_PYLON_READ_TOKEN row from its own folder without /shared', () => {
    const resolved = resolve(
      {
        entries: [row(PATH, 'IRP_PYLON_READ_TOKEN', 'own-pylon-key')],
        refused: [],
      },
      ['IRP_PYLON_READ_TOKEN']
    );
    expect(resolved.missing).toEqual([]);
    expect(resolved.secrets).toEqual({
      IRP_PYLON_READ_TOKEN: {
        value: 'own-pylon-key',
        id: `${PATH}/IRP_PYLON_READ_TOKEN`,
        version: 1,
        source: 'own',
      },
    });
  });

  it('resolves the approved ${production.shared.PYLON_API_KEY} own-folder reference', () => {
    const read = accept([row(PATH, 'IRP_PYLON_READ_TOKEN', '${production.shared.PYLON_API_KEY}')]);
    expect(read.newlyRefused).toEqual([]);
    const resolved = resolve(read.copy, ['IRP_PYLON_READ_TOKEN']);
    expect(resolved.missing).toEqual([]);
    expect(resolved.secrets).toEqual({
      IRP_PYLON_READ_TOKEN: {
        value: 'shared-pylon-key',
        id: '/shared/PYLON_API_KEY',
        version: 1,
        source: 'own',
        sharedTarget: 'PYLON_API_KEY',
      },
    });
  });

  it('refuses an own-folder reference to a different /shared secret', () => {
    const read = accept([
      row(PATH, 'IRP_PYLON_READ_TOKEN', '${production.shared.IRP_AXIOM_QUERY_TOKEN}'),
    ]);
    expect(read.newlyRefused).toEqual([
      {
        path: PATH,
        name: 'IRP_PYLON_READ_TOKEN',
        version: 1,
        keptLastGood: false,
      },
    ]);
    const resolved = resolve(read.copy, ['IRP_PYLON_READ_TOKEN']);
    expect(resolved.secrets).toEqual({});
    expect(resolved.missing).toEqual(['IRP_PYLON_READ_TOKEN']);
  });

  it('refuses a /shared reference on an unaliased internal-read-proxy secret', () => {
    const read = accept([
      row(PATH, 'IRP_AXIOM_QUERY_TOKEN', '${production.shared.IRP_AXIOM_QUERY_TOKEN}'),
    ]);
    expect(read.newlyRefused).toEqual([
      {
        path: PATH,
        name: 'IRP_AXIOM_QUERY_TOKEN',
        version: 1,
        keptLastGood: false,
      },
    ]);
    const resolved = resolve(read.copy, ['IRP_AXIOM_QUERY_TOKEN']);
    expect(resolved.secrets).toEqual({});
    expect(resolved.missing).toEqual(['IRP_AXIOM_QUERY_TOKEN']);
  });

  it('blocks fallback to a same-named /shared row when the own folder omits IRP_PYLON_READ_TOKEN', () => {
    const own: FolderCopy = { entries: [], refused: [] };
    const resolved = resolve(own, ['IRP_PYLON_READ_TOKEN']);
    expect(resolved.secrets).toEqual({});
    expect(resolved.missing).toEqual(['IRP_PYLON_READ_TOKEN']);
  });
});
