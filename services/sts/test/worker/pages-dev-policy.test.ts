import { describe, expect, it } from 'vitest';
import { resolveWorkloadSecrets, type FolderCopy } from '../../src/bundle/resolve';
import { policyIndex } from '../../src/policy';
import { bundleFolder, policyFileProblems } from '../../src/policy/schema';

// The pages-dev Worker reads four names over its STS binding and calls the web app's pages-auth
// routes with STS tokens (U1) instead of the shared deployment secret.
const EXCHANGE = 'PAGES_KILO_EXCHANGE_SECRET';
const CANONICAL_EXCHANGE = 'PAGES_DEV_AUTH_SECRET';

describe('shipped pages-dev policy', () => {
  it('grants the four bundle names and the two pages-auth web scopes in production only', () => {
    const policy = policyIndex.get('production', 'pages-dev');
    expect(policy).toMatchObject({
      workload: 'pages-dev',
      environments: ['production'],
      identity: { kind: 'worker-binding' },
      secrets: [
        'PAGES_KILO_EXCHANGE_SECRET',
        'NOTEBOOK_CLOUD_APP_SESSION_KEYS',
        'PAGES_SLACK_BOT_TOKEN',
        'PAGES_SLACK_SIGNING_SECRET',
      ],
      audiences: ['web'],
      scopes: ['web:pages-auth.exchange', 'web:pages-auth.organization-members.read'],
      dynamic: [],
      environmentGrants: {},
      aliases: { [EXCHANGE]: CANONICAL_EXCHANGE },
    });
    if (policy === null) throw new Error('pages-dev is not served in production');
    expect(policyFileProblems(policy)).toEqual([]);
    expect(bundleFolder(policy)).toEqual({ root: '/workloads', path: '/workloads/pages-dev' });
    expect(policyIndex.get('staging', 'pages-dev')).toBeNull();
  });

  it('resolves the exchange secret from a plain row, the approved /shared reference, and nothing else', () => {
    const policy = policyIndex.get('production', 'pages-dev');
    if (policy === null) throw new Error('pages-dev is not served in production');
    const path = bundleFolder(policy).path;
    const shared: FolderCopy = {
      entries: [
        {
          path: '/shared',
          name: CANONICAL_EXCHANGE,
          value: `shared:${CANONICAL_EXCHANGE}`,
          id: `/shared/${CANONICAL_EXCHANGE}`,
          version: 1,
        },
      ],
      refused: [],
    };
    const ownRow = (value: string, sharedTarget?: string) => ({
      path,
      name: EXCHANGE,
      value,
      id: `${path}/${EXCHANGE}`,
      version: 1,
      ...(sharedTarget === undefined ? {} : { sharedTarget }),
    });
    const resolve = (entries: FolderCopy['entries']) =>
      resolveWorkloadSecrets(
        path,
        [EXCHANGE],
        { entries, refused: [] },
        shared,
        policy.aliases,
        policy.localOnlySecrets
      );

    // Wave 2 rollout: /workloads/pages-dev still holds the plain value.
    expect(resolve([ownRow(`local:${EXCHANGE}`)])).toMatchObject({
      missing: [],
      secrets: { [EXCHANGE]: { value: `local:${EXCHANGE}`, source: 'own' } },
    });
    // Wave 3 cutover: the row references the canonical /shared row.
    expect(resolve([ownRow(`shared:${CANONICAL_EXCHANGE}`, CANONICAL_EXCHANGE)])).toMatchObject({
      missing: [],
      secrets: {
        [EXCHANGE]: {
          value: `shared:${CANONICAL_EXCHANGE}`,
          source: 'own',
          sharedTarget: CANONICAL_EXCHANGE,
        },
      },
    });
    // Another /shared target is not approved for this name.
    expect(resolve([ownRow('shared:OTHER', 'OTHER')]).missing).toEqual([EXCHANGE]);
  });
});
