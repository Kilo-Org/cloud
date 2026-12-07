import { describe, expect, it } from 'vitest';
import {
  acceptFolderRead,
  resolveWorkloadSecrets,
  sharedReferenceTargets,
  type FolderCopy,
} from '../../src/bundle/resolve';
import { policyIndex } from '../../src/policy';
import { bundleFolder, policyFileProblems } from '../../src/policy/schema';

// The pages-dev Worker reads four names over its STS binding and calls the web app's pages-auth
// routes with STS tokens (U1) instead of the shared deployment secret.
const EXCHANGE = 'PAGES_KILO_EXCHANGE_SECRET';
const CANONICAL_EXCHANGE = 'PAGES_DEV_AUTH_SECRET';
/** A real /shared row this policy does not approve for the exchange name. */
const OTHER_TARGET = 'SENTRY_AUTH_TOKEN';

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

  it('accepts only the approved /shared reference and always serves a plain own row first', () => {
    const policy = policyIndex.get('production', 'pages-dev');
    if (policy === null) throw new Error('pages-dev is not served in production');
    const path = bundleFolder(policy).path;
    const aliases = policy.aliases ?? {};
    const shared: FolderCopy = {
      entries: [CANONICAL_EXCHANGE, OTHER_TARGET].map(name => ({
        path: '/shared',
        name,
        value: `shared-value:${name}`,
        id: `/shared/${name}`,
        version: 1,
      })),
      refused: [],
    };
    const reference = (target: string) => ({
      path,
      name: EXCHANGE,
      value: `\${production.shared.${target}}`,
      id: `${path}/${EXCHANGE}`,
      version: 1,
    });
    const accept = (entries: FolderCopy['entries']) =>
      acceptFolderRead(
        entries,
        null,
        'production',
        sharedReferenceTargets(shared),
        new Map([[path, aliases]])
      );
    const resolve = (own: FolderCopy) =>
      resolveWorkloadSecrets(
        path,
        [EXCHANGE],
        own,
        shared,
        policy.aliases,
        policy.localOnlySecrets
      );

    // Wave 2 rollout: a plain own row is served as written, never the same-named /shared row.
    const plain = resolve({
      entries: [
        {
          path,
          name: EXCHANGE,
          value: 'own-plain-value',
          id: `${path}/${EXCHANGE}`,
          version: 1,
        },
      ],
      refused: [],
    });
    expect(plain).toMatchObject({
      missing: [],
      secrets: { [EXCHANGE]: { value: 'own-plain-value', source: 'own' } },
    });

    // Wave 3 cutover: the raw Infisical reference resolves to the canonical /shared value.
    const approved = accept([reference(CANONICAL_EXCHANGE)]);
    expect(resolve(approved.copy)).toMatchObject({
      missing: [],
      secrets: {
        [EXCHANGE]: {
          value: `shared-value:${CANONICAL_EXCHANGE}`,
          source: 'own',
          sharedTarget: CANONICAL_EXCHANGE,
        },
      },
    });

    // A reference to another row /shared holds is refused and left out of the bundle.
    const unapproved = accept([reference(OTHER_TARGET)]);
    const refused = resolve(unapproved.copy);
    expect(refused.secrets).not.toHaveProperty(EXCHANGE);
    expect(refused.missing).toEqual([EXCHANGE]);
  });
});
