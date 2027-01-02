import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import {
  GITHUB_APP_PERMISSION_NAMES,
  GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS,
  GITHUB_APP_TOKEN_MAX_TTL_SECONDS,
  GITHUB_RELAY_ERROR_HEADER,
  GITHUB_RELAY_UPSTREAM_HEADER,
  GITHUB_RELAY_UPSTREAM_VALUE,
} from '@kilocode/sts-contracts';
import { exportPKCS8, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { AuditLog, STALE_ALARM_GRACE_MS } from '../../src/audit/log';
import {
  GITHUB_APP_PRIVATE_KEY_SECRET,
  GITHUB_APP_TOKEN_MINT_BUDGET_MS,
  GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  GITHUB_APP_TOKEN_ROW_RETENTION_MS,
  MINTING_FOLDER,
  RELAY_DELAY_MS,
} from '../../src/constants';
import {
  GithubAppTokenDO,
  MAX_REVOKES_PER_ALARM,
  type GithubAppTokenMintRequest,
} from '../../src/dos/GithubAppTokenDO';
import { getGithubAppTokenStub } from '../../src/dos/stubs';
import { loadPolicies, type PolicyIndex } from '../../src/policy/load';
import { githubAppTokenGrant, type GithubAppTokenGrant } from '../../src/policy/schema';
import {
  extractLegacySealedRevocation,
  replicateSealedRevocation,
  sealedCount,
} from './github-app-token-support';
import { stubOfflineNetwork } from './manager';
import { resetGithubAppTokenObject } from './reset';
import { config, env, fixtureIdentityDigest } from './test-env';

const WORKFLOW = 'acme/maintainer/.github/workflows/publish.yml@refs/heads/main';
const WORKLOAD = 'ci-app-token';
const INSTALLATION_ID = 77;
const RELAY_URL = 'https://github-app-relay.sts-test.invalid/sts-github-app';

const policyIndex = loadPolicies({
  'ci-app-token.yaml': `
workload: ${WORKLOAD}
environments: [development]
identity:
  kind: github-oidc
  repository: acme/maintainer
  repositoryId: '900'
  repositoryOwnerId: '902'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${WORKFLOW}]
  events: [push]
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets]
    permissions:
      contents: read
      members: read
    maxPerHour: 4
`,
});

function stub() {
  return getGithubAppTokenStub(env, config);
}

function grant(): GithubAppTokenGrant {
  const policy = policyIndex.get(config.environment, WORKLOAD);
  const found = policy === null ? undefined : githubAppTokenGrant(policy);
  if (found === undefined) throw new Error('missing fixture github-app-token grant');
  return found;
}

function withoutGrant(index: PolicyIndex): PolicyIndex {
  return {
    ...index,
    get: (environment, workload) => {
      const policy = index.get(environment, workload);
      return policy !== null && workload === WORKLOAD ? { ...policy, dynamic: [] } : policy;
    },
  };
}

async function mintRequest(): Promise<GithubAppTokenMintRequest> {
  return {
    environment: config.environment,
    policyIdentityDigest: await fixtureIdentityDigest(policyIndex, config.environment, WORKLOAD),
    caller: {
      workload: WORKLOAD,
      identity: 'github',
      channel: 'http',
      run: { jobWorkflowRef: WORKFLOW, runId: '5000' },
    },
    grant: grant(),
    repositories: ['Kilo-Org/widgets'],
    permissions: { contents: 'read' },
    requestedAt: Date.now(),
  };
}

type DeleteAnswer =
  | { status: number; headers?: Record<string, string>; body?: string }
  | { transportError: true };

type Recorded = {
  method: string;
  origin: string;
  path: string;
  authorization: string | null;
  body: unknown;
};

type PostAnswer = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
};

type Fakes = {
  calls: Recorded[];
  postAnswers: PostAnswer[];
  deleteAnswers: DeleteAnswer[];
  deleteStatus: number;
  onCreate: (() => Promise<void>) | null;
  onDelete: (() => Promise<void>) | null;
};

function invalidTokenReply(token: string, now: number): PostAnswer {
  return {
    status: 201,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token,
      expires_at: new Date(now + 3600_000).toISOString(),
      permissions: { contents: 'read', members: 'read', metadata: 'read' },
      repositories: [{ full_name: 'Kilo-Org/widgets' }],
      repository_selection: 'selected',
    }),
  };
}

/** Local GitHub and manager stub; faults are scripted per test and never leave the test isolate. */
function installFakes(pem: string): Fakes {
  const calls: Recorded[] = [];
  const fakes: Fakes = {
    calls,
    postAnswers: [],
    deleteAnswers: [],
    deleteStatus: 204,
    onCreate: null,
    onDelete: null,
  };
  let serial = 0;
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    const method = init?.method ?? 'GET';
    if (url.origin === 'https://manager.sts-test.invalid') {
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: 'manager-access-token', expiresIn: 600 });
      }
      if (url.pathname === '/api/v4/secrets') {
        const secrets =
          url.searchParams.get('secretPath') === MINTING_FOLDER &&
          url.searchParams.get('recursive') === 'false'
            ? [
                {
                  id: 'app-key-id',
                  secretKey: GITHUB_APP_PRIVATE_KEY_SECRET,
                  secretValue: pem,
                  version: 3,
                  type: 'shared',
                  secretPath: MINTING_FOLDER,
                  secretValueHidden: false,
                },
              ]
            : [];
        return Response.json({ secrets, imports: [] });
      }
      return new Response('not found', { status: 404 });
    }
    const isRelay =
      url.origin === new URL(RELAY_URL).origin && url.pathname.startsWith('/sts-github-app/');
    if (url.origin !== 'https://api.github.com' && !isRelay) {
      return new Response('not found', { status: 404 });
    }
    const path = isRelay ? url.pathname.slice('/sts-github-app'.length) : url.pathname;
    const upstreamHeaders: Record<string, string> = isRelay
      ? { [GITHUB_RELAY_UPSTREAM_HEADER]: GITHUB_RELAY_UPSTREAM_VALUE }
      : {};
    const raw = init?.body;
    const body: unknown = typeof raw === 'string' ? JSON.parse(raw) : null;
    calls.push({
      method,
      origin: url.origin,
      path,
      authorization: new Headers(init?.headers).get('authorization'),
      body,
    });
    if (path === '/orgs/Kilo-Org/installation' && method === 'GET') {
      return Response.json(
        {
          id: INSTALLATION_ID,
          app_slug: 'kilo-maintainer',
          account: { login: 'Kilo-Org' },
        },
        { headers: upstreamHeaders }
      );
    }
    if (path === `/app/installations/${INSTALLATION_ID}/access_tokens` && method === 'POST') {
      await fakes.onCreate?.();
      const seeded = fakes.postAnswers.shift();
      if (seeded !== undefined) {
        return new Response(seeded.body ?? null, {
          status: seeded.status,
          headers: { ...upstreamHeaders, ...seeded.headers },
        });
      }
      const request = body as { repositories: string[]; permissions: Record<string, string> };
      serial += 1;
      return Response.json(
        {
          token: `fixture-installation-value-${serial}`,
          expires_at: new Date(Date.now() + 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
          permissions: { ...request.permissions, metadata: 'read' },
          repositories: request.repositories.map(name => ({ full_name: `Kilo-Org/${name}` })),
          repository_selection: 'selected',
        },
        { headers: upstreamHeaders }
      );
    }
    if (path === '/installation/token' && method === 'DELETE') {
      await fakes.onDelete?.();
      const answer = fakes.deleteAnswers.shift();
      if (answer !== undefined && 'transportError' in answer) {
        throw new TypeError('seeded transport failure');
      }
      // A relay-originated refusal must not carry the upstream GitHub response marker.
      const headers: Record<string, string> =
        answer?.headers?.[GITHUB_RELAY_ERROR_HEADER] !== undefined
          ? { ...answer.headers }
          : { ...upstreamHeaders, ...answer?.headers };
      return new Response(answer?.body ?? null, {
        status: answer?.status ?? fakes.deleteStatus,
        headers,
      });
    }
    return new Response('not found', { status: 404 });
  };
  vi.stubGlobal('fetch', fetchImpl);
  return fakes;
}

async function mintToken(): Promise<void> {
  const result = await stub().mint(await mintRequest());
  expect(result.status).toBe('minted');
}

function clearAuditRows(state: DurableObjectState): void {
  for (const table of ['audit_event', 'audit_watermark', 'audit_prune']) {
    state.storage.sql.exec(`DELETE FROM ${table}`);
  }
}

async function restart(): Promise<void> {
  await runInDurableObject(stub(), (_instance, state) => state.abort('test restart')).catch(
    () => undefined
  );
}

async function coldStartAlarm(): Promise<number | null> {
  await restart();
  return await runInDurableObject(stub(), (_instance, state) => state.storage.getAlarm());
}

async function failedSlotSnapshot() {
  return await runInDurableObject(stub(), async (_instance, state) => ({
    rows: state.storage.sql
      .exec<Record<string, string | number | null>>(
        'SELECT state, expires_at, policy_identity_digest, sealed_token FROM github_app_token'
      )
      .toArray(),
    backoff: state.storage.kv.get('github-token-revoke-backoff'),
    alarm: await state.storage.getAlarm(),
  }));
}

let keyPem: string;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  keyPem = await exportPKCS8(pair.privateKey);
});

beforeEach(async () => {
  stubOfflineNetwork();
  vi.useRealTimers();
  GithubAppTokenDO.policyIndexOverride = policyIndex;
  await resetGithubAppTokenObject(stub());
});

afterEach(() => {
  stubOfflineNetwork();
  vi.restoreAllMocks();
  vi.useRealTimers();
  GithubAppTokenDO.policyIndexOverride = policyIndex;
});

it('pre-arms the alarm before GitHub token creation and keeps it across a mid-mint crash', async () => {
  const start = 1_800_000_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  let duringCreate: number | null = null;
  await runInDurableObject(stub(), async (instance, state) => {
    fakes.onCreate = async () => {
      duringCreate = await state.storage.getAlarm();
      // Seed an isolate crash while the GitHub create call is in flight: mint()'s finally
      // never runs, so only the pre-armed alarm remains durable.
      state.abort('seeded mid-mint crash');
    };
    await instance.mint(await mintRequest()).catch(() => undefined);
  }).catch(() => undefined);
  expect(duringCreate).toBe(start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + RELAY_DELAY_MS);
  const afterCrash = await coldStartAlarm();
  expect(afterCrash).toBe(start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + RELAY_DELAY_MS);
});

it.each(['audit', 'sealed', 'token-row'] as const)(
  'cold-starts with a missing alarm for persisted %s work',
  async kind => {
    const start = 1_800_010_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    installFakes(keyPem);
    await mintToken();
    await runInDurableObject(stub(), async (_instance, state) => {
      if (kind !== 'sealed') {
        state.storage.sql.exec(
          'UPDATE github_app_token SET sealed_token = NULL WHERE sealed_token IS NOT NULL'
        );
      }
      if (kind !== 'audit') clearAuditRows(state);
      if (kind !== 'token-row') {
        state.storage.sql.exec('DELETE FROM github_app_token WHERE sealed_token IS NULL');
      }
      await state.storage.deleteAlarm();
    });
    const expected =
      kind === 'audit'
        ? start + RELAY_DELAY_MS
        : kind === 'sealed'
          ? start + 60_000
          : start + GITHUB_APP_TOKEN_ROW_RETENTION_MS + 1;
    expect(await coldStartAlarm()).toBe(expected);
  }
);

it('cold-starts by replacing a stale past alarm with the pending work alarm', async () => {
  const start = 1_800_020_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  installFakes(keyPem);
  await mintToken();
  const stale = start - STALE_ALARM_GRACE_MS - 60_000;
  await runInDurableObject(stub(), async (_instance, state) => {
    await state.storage.setAlarm(stale);
  });
  expect(await coldStartAlarm()).toBe(start + RELAY_DELAY_MS);
});

it('never arms an alarm on an empty cold-started object', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_030_000_000);
  expect(await coldStartAlarm()).toBeNull();
});

it('cold-start seeding respects persisted backoff, then cursor, then periodic checks', async () => {
  const start = 1_800_040_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  installFakes(keyPem);
  await mintToken();
  await runInDurableObject(stub(), async (_instance, state) => {
    clearAuditRows(state);
  });
  await runInDurableObject(stub(), async (_instance, state) => {
    state.storage.kv.put('github-token-revoke-backoff', {
      until: start + 120_000,
      consecutiveFailures: 2,
    });
    state.storage.kv.put('github-token-revoke-cursor', 'github-token-revoke:0-0001');
    await state.storage.deleteAlarm();
  });
  expect(await coldStartAlarm()).toBe(start + 120_000);

  await runInDurableObject(stub(), async (_instance, state) => {
    state.storage.kv.delete('github-token-revoke-backoff');
    await state.storage.deleteAlarm();
  });
  expect(await coldStartAlarm()).toBe(start + 1_000);

  await runInDurableObject(stub(), async (_instance, state) => {
    state.storage.kv.delete('github-token-revoke-cursor');
    await state.storage.deleteAlarm();
  });
  expect(await coldStartAlarm()).toBe(start + 60_000);
});

it('cold-starts with a legacy KV sealed sidecar and seeds the revocation check', async () => {
  const start = 1_800_045_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  installFakes(keyPem);
  await mintToken();
  await runInDurableObject(stub(), (_instance, state) => {
    const legacy = extractLegacySealedRevocation(state);
    clearAuditRows(state);
    state.storage.kv.put('github-token-revoke:legacy', legacy);
    return state.storage.deleteAlarm();
  });
  expect(await coldStartAlarm()).toBe(start + 60_000);
});

it('revokes SQL rows with malformed metadata while keeping org-only empty repositories valid', async () => {
  const start = 1_800_047_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mintToken();
  await runInDurableObject(stub(), (_instance, state) => {
    const row = state.storage.sql
      .exec<Record<string, string | number | null>>(
        'SELECT workload, run_id, run_attempt, installation, state, created_at, expires_at, policy_identity_digest, sealed_token FROM github_app_token WHERE sealed_token IS NOT NULL LIMIT 1'
      )
      .toArray()[0];
    if (row === undefined) throw new Error('no sealed revocation entry');
    state.storage.sql.exec('DELETE FROM github_app_token');
    const insert = (slot: number, repositories: unknown, permissions: unknown) => {
      state.storage.sql.exec(
        `INSERT INTO github_app_token (slot, workload, run_id, run_attempt, installation, repositories, permissions, state, created_at, expires_at, policy_identity_digest, sealed_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        slot,
        row.workload ?? null,
        row.run_id ?? null,
        row.run_attempt ?? null,
        row.installation ?? null,
        JSON.stringify(repositories),
        JSON.stringify(permissions),
        row.state ?? null,
        row.created_at ?? null,
        row.expires_at ?? null,
        row.policy_identity_digest ?? null,
        row.sealed_token ?? null
      );
    };
    insert(
      1,
      Array.from({ length: 33 }, () => 'Kilo-Org/widgets'),
      { contents: 'read' }
    );
    insert(2, [], { members: 'read' });
    insert(3, ['Kilo-Org/widgets'], {});
  });

  await runDurableObjectAlarm(stub());
  const remaining = await runInDurableObject(stub(), (_instance, state) => ({
    sealed: sealedCount(state),
    repositories: state.storage.sql
      .exec<{ repositories: string }>(
        'SELECT repositories FROM github_app_token WHERE sealed_token IS NOT NULL'
      )
      .toArray()
      .map(row => row.repositories),
  }));
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
  expect(remaining).toEqual({ sealed: 1, repositories: ['[]'] });
});

it('revokes legacy KV revocation sidecars whose metadata fails the canonical schemas', async () => {
  const start = 1_800_048_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mintToken();
  await runInDurableObject(stub(), (_instance, state) => {
    const base = extractLegacySealedRevocation(state);
    clearAuditRows(state);
    state.storage.kv.put('github-token-revoke:bad-permission', {
      ...base,
      permissions: { contents: 'read', not_a_permission: 'read' },
    });
    state.storage.kv.put('github-token-revoke:empty-permissions', {
      ...base,
      permissions: {},
    });
    state.storage.kv.put('github-token-revoke:bad-repository', {
      ...base,
      repositories: ['Kilo-Org/widgets', 'not a repository'],
    });
  });

  await runDurableObjectAlarm(stub());
  const remaining = await runInDurableObject(stub(), (_instance, state) => ({
    sealed: sealedCount(state),
  }));
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(3);
  expect(remaining).toEqual({ sealed: 0 });
});

it('retains malformed legacy KV revocation sidecars when revocation fails', async () => {
  const start = 1_800_048_500_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mintToken();
  await runInDurableObject(stub(), (_instance, state) => {
    const legacy = extractLegacySealedRevocation(state);
    clearAuditRows(state);
    state.storage.kv.put('github-token-revoke:malformed', {
      ...legacy,
      permissions: { contents: 'read', not_a_permission: 'read' },
    });
  });
  fakes.deleteStatus = 500;

  await runDurableObjectAlarm(stub());
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  const retained = await runInDurableObject(stub(), (_instance, state) => ({
    malformed: state.storage.kv.get('github-token-revoke:malformed') !== undefined,
  }));
  expect(retained).toEqual({ malformed: true });
});

it('keeps a token covered by 32 requested permissions plus implicit metadata read', async () => {
  const start = 1_800_049_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mintToken();
  const permissions = Object.fromEntries(
    GITHUB_APP_PERMISSION_NAMES.filter(name => name !== 'metadata')
      .slice(0, 32)
      .map(name => [name, 'read'])
  );
  const manyPermissionsPolicy = loadPolicies({
    'ci-app-token.yaml': `
workload: ${WORKLOAD}
environments: [development]
identity:
  kind: github-oidc
  repository: acme/maintainer
  repositoryId: '900'
  repositoryOwnerId: '902'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${WORKFLOW}]
  events: [push]
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets]
    permissions:
${Object.keys(permissions)
  .map(name => `      ${name}: read`)
  .join('\n')}
    maxPerHour: 4
`,
  });
  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.sql.exec(
      'UPDATE github_app_token SET permissions = ? WHERE sealed_token IS NOT NULL',
      JSON.stringify({ ...permissions, metadata: 'read' })
    );
  });
  GithubAppTokenDO.policyIndexOverride = manyPermissionsPolicy;

  await runDurableObjectAlarm(stub());
  const remaining = await runInDurableObject(stub(), (_instance, state) => ({
    sealed: sealedCount(state),
  }));
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
  expect(remaining).toEqual({ sealed: 1 });
});

it('fails closed when pre-arming the alarm fails before minting and the next denied mint re-arms', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_050_000_000);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const observed = await runInDurableObject(stub(), async (instance, state) => {
    const setAlarm = vi
      .spyOn(state.storage, 'setAlarm')
      .mockRejectedValue(new Error('seeded setAlarm failure'));
    try {
      const result = await instance.mint(await mintRequest());
      const states = state.storage.sql
        .exec<{ state: string }>('SELECT state FROM github_app_token')
        .toArray()
        .map(row => row.state);
      const alarm = await state.storage.getAlarm();
      return { result, states, alarm };
    } finally {
      setAlarm.mockRestore();
    }
  });
  expect(observed.result).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  expect(fakes.calls).toHaveLength(0);
  expect(observed.states).toEqual(['failed']);
  expect(observed.alarm).toBeNull();

  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  const denied = await stub().mint(await mintRequest());
  expect(denied).toEqual({ status: 'denied', reason: 'grant_not_allowed' });
  const rearmed = await runInDurableObject(stub(), async (_instance, state) =>
    state.storage.getAlarm()
  );
  expect(rearmed).not.toBeNull();
});

it('keeps an in-flight mint pre-arm when an alarm runs concurrently', async () => {
  const start = 1_800_060_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fakes.onCreate = async () => {
    entered.resolve();
    await release.promise;
  };
  const observed = await runInDurableObject(stub(), async (instance, state) => {
    const mintPromise = instance.mint(await mintRequest());
    await entered.promise;
    const preArm = await state.storage.getAlarm();
    await instance.alarm();
    const afterAlarm = await state.storage.getAlarm();
    release.resolve();
    const minted = await mintPromise;
    const finalAlarm = await state.storage.getAlarm();
    return { preArm, afterAlarm, minted, finalAlarm };
  });
  expect(observed.preArm).toBe(start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + RELAY_DELAY_MS);
  expect(observed.afterAlarm).toBe(start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + RELAY_DELAY_MS);
  expect(observed.minted.status).toBe('minted');
  expect(observed.finalAlarm).toBe(start + RELAY_DELAY_MS);
});

it('does not push back an alarm a mint schedules while an alarm is awaiting revocation', async () => {
  const start = 1_800_065_000_000;
  // The alarm due from the initial mint runs at its scheduled wake, before the periodic
  // revocation check the mint also seeded.
  const mid = start + RELAY_DELAY_MS;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  await mintToken();
  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  const deleteEntered = Promise.withResolvers<void>();
  const releaseDelete = Promise.withResolvers<void>();
  fakes.onDelete = async () => {
    deleteEntered.resolve();
    await releaseDelete.promise;
  };
  vi.setSystemTime(mid);
  const observed = await runInDurableObject(stub(), async (instance, state) => {
    await state.storage.deleteAlarm();
    const alarmPromise = instance.alarm();
    await deleteEntered.promise;
    // The concurrent mint finishes and schedules its own wake while the handler is still
    // awaiting the revocation call.
    GithubAppTokenDO.policyIndexOverride = policyIndex;
    const minted = await instance.mint(await mintRequest());
    const mintAlarm = await state.storage.getAlarm();
    vi.setSystemTime(mid + 20_000);
    releaseDelete.resolve();
    await alarmPromise;
    const finalAlarm = await state.storage.getAlarm();
    return { minted, mintAlarm, finalAlarm };
  });
  expect(observed.minted.status).toBe('minted');
  expect(observed.mintAlarm).toBe(mid + RELAY_DELAY_MS);
  expect(observed.finalAlarm).toBe(mid + RELAY_DELAY_MS);
});

it('keeps the revoke budget continuation when a concurrent mint schedules a periodic check', async () => {
  const start = 1_800_066_000_000;
  const mid = start + RELAY_DELAY_MS;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mintToken();
  await replicateSealedRevocation(6);
  const sealedRows = await runInDurableObject(stub(), async (_instance, state) => {
    clearAuditRows(state);
    const rows = state.storage.sql
      .exec<{ slot: number; sealed_token: string }>(
        'SELECT slot, sealed_token FROM github_app_token WHERE sealed_token IS NOT NULL ORDER BY slot'
      )
      .toArray();
    // Hide the sealed work during object construction so the fresh alarm starts with no scheduled
    // revocation check, and keep the hidden rows from seeding an earlier prune deadline. Their
    // different workload also keeps them out of the concurrent mint's hourly limit while staying
    // due for revocation; restore the sealed tokens before running the sweep so that mint seeds
    // the first check.
    state.storage.sql.exec(
      "UPDATE github_app_token SET workload = 'revocation-fixture', sealed_token = NULL"
    );
    await state.storage.deleteAlarm();
    return rows;
  });
  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let deletes = 0;
  fakes.onDelete = async () => {
    deletes += 1;
    if (deletes === 1) {
      entered.resolve();
      await release.promise;
    }
  };
  vi.setSystemTime(mid);
  await restart();
  const observed = await runInDurableObject(stub(), async (instance, state) => {
    for (const row of sealedRows) {
      state.storage.sql.exec(
        'UPDATE github_app_token SET sealed_token = ? WHERE slot = ?',
        row.sealed_token,
        row.slot
      );
    }
    await state.storage.deleteAlarm();
    const alarmPromise = instance.alarm();
    await entered.promise;
    // The concurrent mint finishes and schedules its periodic revocation check while the cold
    // alarm's sweep is awaiting the fifth revocation, a budget continuation one second out.
    GithubAppTokenDO.policyIndexOverride = policyIndex;
    const minted = await instance.mint(await mintRequest());
    GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
    release.resolve();
    await alarmPromise;
    return {
      minted,
      cursor: state.storage.kv.get('github-token-revoke-cursor'),
      sealed: sealedCount(state),
      alarm: await state.storage.getAlarm(),
    };
  });
  expect(observed.minted.status).toBe('minted');
  expect(observed.sealed).toBe(2);
  expect(observed.cursor).toBeDefined();
  expect(observed.alarm).toBe(mid + 1_000);

  vi.setSystemTime(mid + 1_001);
  await runDurableObjectAlarm(stub());
  const recovered = await runInDurableObject(stub(), (_instance, state) => ({
    cursor: state.storage.kv.get('github-token-revoke-cursor'),
    sealed: sealedCount(state),
  }));
  expect(recovered).toEqual({ cursor: undefined, sealed: 0 });
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(7);
});

it('preserves a concurrent mint Retry-After backoff when the revocation sweep completes', async () => {
  const start = 1_800_068_000_000;
  const mid = start + RELAY_DELAY_MS;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await mintToken();
  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.kv.put('github-token-revoke-backoff', {
      until: start - 1,
      consecutiveFailures: 1,
    });
  });
  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let deletes = 0;
  fakes.onDelete = async () => {
    deletes += 1;
    if (deletes === 1) {
      entered.resolve();
      await release.promise;
    }
  };
  fakes.deleteAnswers.push({ status: 429, headers: { 'retry-after': '120' } }, { status: 204 });
  vi.setSystemTime(mid);
  await restart();
  const observed = await runInDurableObject(stub(), async (instance, state) => {
    await state.storage.deleteAlarm();
    const alarmPromise = instance.alarm();
    await entered.promise;
    GithubAppTokenDO.policyIndexOverride = policyIndex;
    fakes.postAnswers.push(invalidTokenReply('opaque-concurrent-backoff', mid));
    const minted = await instance.mint(await mintRequest());
    GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
    clearAuditRows(state);
    release.resolve();
    await alarmPromise;
    return {
      minted,
      backoff: state.storage.kv.get('github-token-revoke-backoff'),
      alarm: await state.storage.getAlarm(),
    };
  });
  expect(observed.minted).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  expect(observed.backoff).toEqual({ until: mid + 120_000, consecutiveFailures: 2 });
  expect(observed.alarm).toBe(mid + 120_000);
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);

  // An alarm before the retained token's Retry-After window must not issue an early DELETE.
  vi.setSystemTime(mid + 60_001);
  await runDurableObjectAlarm(stub());
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
  const early = await failedSlotSnapshot();
  expect(early.backoff).toEqual({ until: mid + 120_000, consecutiveFailures: 2 });
  expect(early.alarm).toBe(mid + 120_000);

  vi.setSystemTime(mid + 120_001);
  await runDurableObjectAlarm(stub());
  const recovered = await failedSlotSnapshot();
  expect(recovered.backoff).toBeUndefined();
  expect(recovered.rows.every(row => row.sealed_token === null)).toBe(true);
});

it('preserves a concurrent mint longer Retry-After backoff when a sweep failure records backoff', async () => {
  const start = 1_800_069_000_000;
  const mid = start + RELAY_DELAY_MS;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await mintToken();
  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.kv.put('github-token-revoke-backoff', {
      until: start - 1,
      consecutiveFailures: 1,
    });
  });
  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let deletes = 0;
  fakes.onDelete = async () => {
    deletes += 1;
    if (deletes === 1) {
      entered.resolve();
      await release.promise;
    }
  };
  fakes.deleteAnswers.push({ status: 429, headers: { 'retry-after': '300' } }, { status: 502 });
  vi.setSystemTime(mid);
  await restart();
  const observed = await runInDurableObject(stub(), async (instance, state) => {
    await state.storage.deleteAlarm();
    const alarmPromise = instance.alarm();
    await entered.promise;
    GithubAppTokenDO.policyIndexOverride = policyIndex;
    fakes.postAnswers.push(invalidTokenReply('opaque-concurrent-backoff', mid));
    const minted = await instance.mint(await mintRequest());
    GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
    clearAuditRows(state);
    release.resolve();
    await alarmPromise;
    return {
      minted,
      backoff: state.storage.kv.get('github-token-revoke-backoff'),
      alarm: await state.storage.getAlarm(),
    };
  });
  expect(observed.minted).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  expect(observed.backoff).toEqual({ until: mid + 300_000, consecutiveFailures: 3 });
  expect(observed.alarm).toBe(mid + 300_000);
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);

  // An alarm inside the longer Retry-After window must not shorten it or issue a DELETE.
  vi.setSystemTime(mid + 200_001);
  await runDurableObjectAlarm(stub());
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
  const early = await failedSlotSnapshot();
  expect(early.backoff).toEqual({ until: mid + 300_000, consecutiveFailures: 3 });
  expect(early.alarm).toBe(mid + 300_000);

  vi.setSystemTime(mid + 300_001);
  await runDurableObjectAlarm(stub());
  const recovered = await failedSlotSnapshot();
  expect(recovered.backoff).toBeUndefined();
  expect(recovered.rows.every(row => row.sealed_token === null)).toBe(true);
});

it('still returns an audited minted token when finally scheduling fails and re-arms on the next denied mint', async () => {
  const start = 1_800_070_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const observed = await runInDurableObject(stub(), async (instance, state) => {
    const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
    let failAfterCreate = false;
    let finallySetAlarmAttempts = 0;
    const setAlarm = vi.spyOn(state.storage, 'setAlarm').mockImplementation(async value => {
      if (failAfterCreate) {
        finallySetAlarmAttempts += 1;
        throw new Error('seeded setAlarm failure');
      }
      await originalSetAlarm(value);
    });
    fakes.onCreate = async () => {
      // Model a concurrent alarm that succeeds and clears AlarmTracker before the mint's
      // finally schedules, then lose the stored alarm: only the finally attempt fails.
      await state.storage.deleteAlarm();
      await instance.alarm();
      await state.storage.deleteAlarm();
      failAfterCreate = true;
    };
    try {
      const minted = await instance.mint(await mintRequest());
      const alarm = await state.storage.getAlarm();
      const auditCount = state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event')
        .toArray().length;
      const tokenState = state.storage.sql
        .exec<{ state: string }>('SELECT state FROM github_app_token')
        .toArray()[0]?.state;
      return { minted, alarm, auditCount, tokenState, finallySetAlarmAttempts };
    } finally {
      setAlarm.mockRestore();
    }
  });
  expect(observed.minted.status).toBe('minted');
  expect(observed.alarm).toBeNull();
  expect(observed.finallySetAlarmAttempts).toBe(1);
  expect(observed.auditCount).toBe(1);
  expect(observed.tokenState).toBe('minted');

  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  const denied = await stub().mint(await mintRequest());
  expect(denied).toEqual({ status: 'denied', reason: 'grant_not_allowed' });
  const rearmed = await runInDurableObject(stub(), async (_instance, state) =>
    state.storage.getAlarm()
  );
  expect(rearmed).not.toBeNull();
});

it('preserves a 502-triggered revocation backoff across a cold restart and retries idempotently', async () => {
  const start = 1_800_080_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mintToken();
  await replicateSealedRevocation(3);
  fakes.deleteAnswers.push({ status: 502 }, { status: 502 }, { status: 502 });
  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  await runDurableObjectAlarm(stub());

  const afterFault = await runInDurableObject(stub(), async (_instance, state) => ({
    backoff: state.storage.kv.get('github-token-revoke-backoff'),
    sealed: sealedCount(state),
  }));
  expect(afterFault.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
  expect(afterFault.sealed).toBe(3);

  vi.setSystemTime(start + 60_001);
  fakes.deleteAnswers.push({ status: 502 }, { status: 502 }, { status: 502 });
  await runDurableObjectAlarm(stub());
  const afterSecondFault = await runInDurableObject(stub(), async (_instance, state) => ({
    backoff: state.storage.kv.get('github-token-revoke-backoff'),
    sealed: sealedCount(state),
  }));
  expect(afterSecondFault).toEqual({
    backoff: { until: start + 180_001, consecutiveFailures: 2 },
    sealed: 3,
  });

  await runInDurableObject(stub(), async (_instance, state) => {
    await state.storage.deleteAlarm();
  });
  expect(await coldStartAlarm()).toBe(start + 180_001);

  vi.setSystemTime(start + 180_002);
  await runDurableObjectAlarm(stub());
  const recovered = await runInDurableObject(stub(), async (_instance, state) => ({
    backoff: state.storage.kv.get('github-token-revoke-backoff'),
    sealed: sealedCount(state),
  }));
  expect(recovered).toEqual({ backoff: undefined, sealed: 0 });
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(9);
});

it('persists exponential backoff for relay-refused 401 revocations and recovers on relay 204', async () => {
  const start = 1_800_090_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mintToken();
  await replicateSealedRevocation(3);
  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  const relayEnv = { ...env, GITHUB_APP_RELAY_URL: RELAY_URL };
  const relayRefused = (): DeleteAnswer => ({
    status: 401,
    headers: { [GITHUB_RELAY_ERROR_HEADER]: 'expired' },
  });
  const runRelayAlarm = async (): Promise<void> => {
    await runInDurableObject(stub(), async (_instance, state) => {
      await state.storage.deleteAlarm();
      await new GithubAppTokenDO(state, relayEnv).alarm();
    });
  };
  const snapshot = async () =>
    await runInDurableObject(stub(), async (_instance, state) => ({
      backoff: state.storage.kv.get('github-token-revoke-backoff'),
      sealed: sealedCount(state),
    }));

  fakes.deleteAnswers.push(relayRefused(), relayRefused(), relayRefused());
  await runRelayAlarm();
  expect(await snapshot()).toEqual({
    backoff: { until: start + 60_000, consecutiveFailures: 1 },
    sealed: 3,
  });

  vi.setSystemTime(start + 60_001);
  fakes.deleteAnswers.push(relayRefused(), relayRefused(), relayRefused());
  await runRelayAlarm();
  expect(await snapshot()).toEqual({
    backoff: { until: start + 180_001, consecutiveFailures: 2 },
    sealed: 3,
  });

  vi.setSystemTime(start + 180_002);
  await runRelayAlarm();
  expect(await snapshot()).toEqual({ backoff: undefined, sealed: 0 });

  const deletes = fakes.calls.filter(call => call.method === 'DELETE');
  expect(deletes).toHaveLength(9);
  expect(
    deletes.every(
      call => call.origin === new URL(RELAY_URL).origin && call.path === '/installation/token'
    )
  ).toBe(true);
});

it('caps exponential revocation backoff at 15 minutes across consecutive transient failures', async () => {
  const start = 1_800_100_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mintToken();
  await replicateSealedRevocation(3);
  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  const queueFault = (): void => {
    fakes.deleteAnswers.push({ status: 502 }, { status: 502 }, { status: 502 });
  };
  const snapshot = async () =>
    await runInDurableObject(stub(), async (_instance, state) => ({
      backoff: state.storage.kv.get('github-token-revoke-backoff'),
      sealed: sealedCount(state),
      alarm: await state.storage.getAlarm(),
    }));
  const deleteCount = (): number => fakes.calls.filter(call => call.method === 'DELETE').length;

  const delays = [60_000, 120_000, 240_000, 480_000, 900_000, 900_000];
  let time = start;
  let lastCappedUntil = 0;
  for (let index = 0; index < delays.length; index += 1) {
    vi.setSystemTime(time);
    queueFault();
    await runDurableObjectAlarm(stub());
    const until = time + delays[index]!;
    expect(await snapshot()).toEqual({
      backoff: { until, consecutiveFailures: index + 1 },
      sealed: 3,
      alarm: until,
    });
    expect(deleteCount()).toBe((index + 1) * 3);
    lastCappedUntil = until;
    time = until + 1;
  }

  // An early wakeup during the capped window dispatches no revocation and preserves the backoff.
  const earlyWake = lastCappedUntil - 100_000;
  vi.setSystemTime(earlyWake);
  const deletesBeforeEarlyWake = deleteCount();
  await runDurableObjectAlarm(stub());
  const earlyWakeSnapshot = await snapshot();
  expect(earlyWakeSnapshot.backoff).toEqual({
    until: lastCappedUntil,
    consecutiveFailures: delays.length,
  });
  expect(earlyWakeSnapshot.sealed).toBe(3);
  expect(earlyWakeSnapshot.alarm).toBe(lastCappedUntil);
  expect(deleteCount()).toBe(deletesBeforeEarlyWake);

  // Once the capped backoff expires and GitHub recovers, the sweep revokes and clears the backoff.
  vi.setSystemTime(time);
  await runDurableObjectAlarm(stub());
  const recovered = await snapshot();
  expect(recovered.backoff).toBeUndefined();
  expect(recovered.sealed).toBe(0);
  expect(deleteCount()).toBe(7 * 3);
});

it('retains a token from an invalid reply after a rate-limited revocation and retries after Retry-After', async () => {
  const start = 1_800_110_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fakes.postAnswers.push(invalidTokenReply('opaque-unverified-rate-limited', start));
  fakes.deleteAnswers.push({ status: 429, headers: { 'retry-after': '120' } });

  expect(await stub().mint(await mintRequest())).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  const retained = await failedSlotSnapshot();
  expect(retained.rows).toHaveLength(1);
  expect(retained.rows[0]).toMatchObject({
    state: 'failed',
    expires_at:
      start + (GITHUB_APP_TOKEN_MAX_TTL_SECONDS + GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS) * 1000,
    policy_identity_digest: null,
  });
  expect(retained.rows[0]?.sealed_token).toEqual(expect.any(String));
  expect(JSON.stringify(retained.rows)).not.toContain('opaque-unverified-rate-limited');
  expect(retained.backoff).toEqual({ until: start + 120_000, consecutiveFailures: 1 });
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);

  // The audit relay wake before the Retry-After window must not issue an early DELETE.
  vi.setSystemTime(start + RELAY_DELAY_MS);
  await runDurableObjectAlarm(stub());
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  const early = await failedSlotSnapshot();
  expect(early.rows[0]?.sealed_token).toEqual(expect.any(String));
  expect(early.backoff).toEqual({ until: start + 120_000, consecutiveFailures: 1 });
  expect(early.alarm).toBe(start + 120_000);

  vi.setSystemTime(start + 120_001);
  fakes.deleteAnswers.push({ status: 204 });
  await runDurableObjectAlarm(stub());
  const recovered = await failedSlotSnapshot();
  expect(recovered.rows[0]?.sealed_token).toBeNull();
  expect(recovered.backoff).toBeUndefined();
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
});

it('retains a token after a 500 revocation and clears it when the sweep gets already_revoked', async () => {
  const start = 1_800_115_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fakes.postAnswers.push(invalidTokenReply('opaque-unverified-500', start));
  fakes.deleteAnswers.push({ status: 500 });

  expect(await stub().mint(await mintRequest())).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  const retained = await failedSlotSnapshot();
  expect(retained.rows[0]?.sealed_token).toEqual(expect.any(String));
  expect(retained.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });

  vi.setSystemTime(start + 60_001);
  fakes.deleteAnswers.push({ status: 401 });
  await runDurableObjectAlarm(stub());
  const recovered = await failedSlotSnapshot();
  expect(recovered.rows[0]?.sealed_token).toBeNull();
  expect(recovered.backoff).toBeUndefined();
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
});

it('retains a token when the minted audit append fails and retries across a cold restart', async () => {
  const start = 1_800_120_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(AuditLog.prototype, 'append').mockRejectedValueOnce(
    new Error('seeded audit append failure')
  );
  fakes.deleteAnswers.push({ status: 500 });

  expect(await stub().mint(await mintRequest())).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  const retained = await failedSlotSnapshot();
  expect(retained.rows[0]).toMatchObject({
    state: 'failed',
    expires_at: start + 3_600_000,
    policy_identity_digest: null,
  });
  expect(retained.rows[0]?.sealed_token).toEqual(expect.any(String));
  expect(retained.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
  expect(await coldStartAlarm()).toBe(start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + RELAY_DELAY_MS);

  // The pre-armed wake before the backoff window expires must not issue an early DELETE.
  vi.setSystemTime(start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + RELAY_DELAY_MS);
  await runDurableObjectAlarm(stub());
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  const early = await failedSlotSnapshot();
  expect(early.rows[0]?.sealed_token).toEqual(expect.any(String));
  expect(early.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
  expect(early.alarm).toBe(start + 60_000);

  vi.setSystemTime(start + 60_001);
  fakes.deleteAnswers.push({ status: 204 });
  await runDurableObjectAlarm(stub());
  const recovered = await failedSlotSnapshot();
  expect(recovered.rows[0]?.sealed_token).toBeNull();
  expect(recovered.backoff).toBeUndefined();
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
});

it('retains a late token revoked after the mint budget with the token expiry', async () => {
  const start = 1_800_125_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fakes.onCreate = async () => {
    vi.setSystemTime(start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + 1);
  };
  fakes.deleteAnswers.push({ status: 500 });

  expect(await stub().mint(await mintRequest())).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  const retained = await failedSlotSnapshot();
  expect(retained.rows[0]).toMatchObject({
    state: 'failed',
    expires_at: start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + 3_600_000,
    policy_identity_digest: null,
  });
  expect(retained.rows[0]?.sealed_token).toEqual(expect.any(String));
  expect(retained.backoff).toEqual({
    until: start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + 1 + 60_000,
    consecutiveFailures: 1,
  });

  const backoff = retained.backoff as { until: number };
  vi.setSystemTime(backoff.until + 1);
  fakes.deleteAnswers.push({ status: 204 });
  await runDurableObjectAlarm(stub());
  const recovered = await failedSlotSnapshot();
  expect(recovered.rows[0]?.sealed_token).toBeNull();
  expect(recovered.backoff).toBeUndefined();
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
});

it('retains a token revoked after the minted audit row when the budget runs out', async () => {
  const start = 1_800_130_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const originalAppend = AuditLog.prototype.append;
  vi.spyOn(AuditLog.prototype, 'append').mockImplementationOnce(async function (
    this: AuditLog,
    stream,
    event
  ): Promise<void> {
    await originalAppend.call(this, stream, event);
    vi.setSystemTime(start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + 1);
  });
  fakes.deleteAnswers.push({ status: 500 });

  expect(await stub().mint(await mintRequest())).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  const retained = await failedSlotSnapshot();
  expect(retained.rows[0]).toMatchObject({
    state: 'failed',
    expires_at: start + 3_600_000,
    policy_identity_digest: null,
  });
  expect(retained.rows[0]?.sealed_token).toEqual(expect.any(String));
  expect(retained.backoff).toEqual({
    until: start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + 1 + 60_000,
    consecutiveFailures: 1,
  });

  const backoff = retained.backoff as { until: number };
  vi.setSystemTime(backoff.until + 1);
  fakes.deleteAnswers.push({ status: 204 });
  await runDurableObjectAlarm(stub());
  const recovered = await failedSlotSnapshot();
  expect(recovered.rows[0]?.sealed_token).toBeNull();
  expect(recovered.backoff).toBeUndefined();
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
});

it('retains a token when initial revocation sealing fails and revoke returns a transient 500', async () => {
  const start = 1_800_135_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fakes.deleteAnswers.push({ status: 500 });

  const observed = await runInDurableObject(stub(), async instance => {
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    let attempts = 0;
    const seal = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => {
      attempts += 1;
      if (attempts === 1) throw new Error('seeded seal failure');
      return await encrypt(...args);
    });
    try {
      return {
        result: await instance.mint(await mintRequest()),
        attempts,
      };
    } finally {
      seal.mockRestore();
    }
  });
  expect(observed.result).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  expect(observed.attempts).toBe(2);
  const retained = await failedSlotSnapshot();
  expect(retained.rows[0]).toMatchObject({
    state: 'failed',
    expires_at: start + 3_600_000,
    policy_identity_digest: null,
  });
  expect(retained.rows[0]?.sealed_token).toEqual(expect.any(String));
  expect(retained.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);

  vi.setSystemTime(start + RELAY_DELAY_MS);
  await runDurableObjectAlarm(stub());
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  const early = await failedSlotSnapshot();
  expect(early.rows[0]?.sealed_token).toEqual(expect.any(String));
  expect(early.alarm).toBe(start + 60_000);

  vi.setSystemTime(start + 60_001);
  fakes.deleteAnswers.push({ status: 204 });
  await runDurableObjectAlarm(stub());
  const recovered = await failedSlotSnapshot();
  expect(recovered.rows[0]?.sealed_token).toBeNull();
  expect(recovered.backoff).toBeUndefined();
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
});

it('does not shorten an active longer Retry-After window when a later compensating revocation fails', async () => {
  const start = 1_800_137_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.kv.put('github-token-revoke-backoff', {
      until: start + 600_000,
      consecutiveFailures: 1,
    });
  });
  vi.setSystemTime(start + 5_000);
  fakes.postAnswers.push(invalidTokenReply('opaque-unverified-backoff', start));
  fakes.deleteAnswers.push({ status: 500 });

  expect(await stub().mint(await mintRequest())).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  const retained = await failedSlotSnapshot();
  expect(retained.rows[0]?.sealed_token).toEqual(expect.any(String));
  expect(retained.backoff).toEqual({ until: start + 600_000, consecutiveFailures: 2 });
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);

  // An alarm before the original Retry-After window must not issue an early DELETE.
  vi.setSystemTime(start + 5_000 + RELAY_DELAY_MS);
  await runDurableObjectAlarm(stub());
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  const early = await failedSlotSnapshot();
  expect(early.rows[0]?.sealed_token).toEqual(expect.any(String));
  expect(early.backoff).toEqual({ until: start + 600_000, consecutiveFailures: 2 });
  expect(early.alarm).toBe(start + 600_000);

  vi.setSystemTime(start + 600_001);
  fakes.deleteAnswers.push({ status: 204 });
  await runDurableObjectAlarm(stub());
  const recovered = await failedSlotSnapshot();
  expect(recovered.rows[0]?.sealed_token).toBeNull();
  expect(recovered.backoff).toBeUndefined();
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
});

it('fails closed without storing plaintext when sealing persistently fails during recovery', async () => {
  const start = 1_800_140_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  fakes.deleteAnswers.push({ status: 500 });

  const result = await runInDurableObject(stub(), async instance => {
    const seal = vi
      .spyOn(crypto.subtle, 'encrypt')
      .mockRejectedValue(new Error('persistent seal failure'));
    try {
      return await instance.mint(await mintRequest());
    } finally {
      seal.mockRestore();
    }
  });
  expect(result).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  const retained = await failedSlotSnapshot();
  expect(retained.rows[0]).toMatchObject({
    state: 'failed',
    expires_at: start + GITHUB_APP_TOKEN_MINT_BUDGET_MS,
    policy_identity_digest: null,
    sealed_token: null,
  });
  expect(JSON.stringify(retained.rows)).not.toContain('fixture-installation-value-1');
  expect(retained.backoff).toBeUndefined();
  expect(
    errorLog.mock.calls.some(
      ([message, fields]) =>
        message === 'sts: github app token revocation could not be tracked; failing closed' &&
        fields !== null &&
        typeof fields === 'object' &&
        (fields as Record<string, unknown>).tracked === false &&
        (fields as Record<string, unknown>).httpStatus === 500 &&
        (fields as Record<string, unknown>).cause === 'other' &&
        (fields as Record<string, unknown>).retryAfterMs === null
    )
  ).toBe(true);
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);

  vi.setSystemTime(start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + 1);
  await runDurableObjectAlarm(stub());
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
});

it('retains a late created token across a 502 revocation failure and retries after backoff', async () => {
  const start = 1_800_200_000_000;
  const late = start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + 1_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fakes.onCreate = async () => {
    vi.setSystemTime(late);
  };
  fakes.deleteAnswers.push({ status: 502 });
  const result = await stub().mint(await mintRequest());
  expect(result).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  const tokenExpiresAt = late + 3_600_000;
  const snapshot = async () =>
    await runInDurableObject(stub(), async (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          state: string;
          policy_identity_digest: string | null;
          expires_at: number;
          sealed_token: string | null;
        }>('SELECT state, policy_identity_digest, expires_at, sealed_token FROM github_app_token')
        .one();
      return {
        row,
        backoff: state.storage.kv.get('github-token-revoke-backoff'),
        sealed: sealedCount(state),
        alarm: await state.storage.getAlarm(),
      };
    });
  const afterFailure = await snapshot();
  expect(afterFailure.row.state).toBe('failed');
  expect(afterFailure.row.policy_identity_digest).toBeNull();
  expect(afterFailure.row.expires_at).toBe(tokenExpiresAt);
  expect(afterFailure.row.sealed_token).not.toBeNull();
  expect(afterFailure.row.sealed_token).not.toContain('fixture-installation-value-1');
  expect(afterFailure.backoff).toEqual({ until: late + 60_000, consecutiveFailures: 1 });
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);

  await runInDurableObject(stub(), (_instance, state) => {
    clearAuditRows(state);
  });
  vi.setSystemTime(late + 1_000);
  await runDurableObjectAlarm(stub());
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);

  expect(await coldStartAlarm()).toBe(late + 60_000);
  const persisted = await snapshot();
  expect(persisted.backoff).toEqual({ until: late + 60_000, consecutiveFailures: 1 });
  expect(persisted.row.sealed_token).toBe(afterFailure.row.sealed_token);

  vi.setSystemTime(late + 60_001);
  await runDurableObjectAlarm(stub());
  const deletes = fakes.calls.filter(call => call.method === 'DELETE');
  expect(deletes).toHaveLength(2);
  expect(deletes[1]?.authorization).toBe(deletes[0]?.authorization);
  const recovered = await snapshot();
  expect(recovered.row.sealed_token).toBeNull();
  expect(recovered.backoff).toBeUndefined();
  expect(recovered.sealed).toBe(0);
});

it('retains a created token when the audit append fails and retries revocation on the alarm', async () => {
  const start = 1_800_210_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.sql.exec(
      "CREATE TRIGGER seed_audit_failure BEFORE INSERT ON audit_event BEGIN SELECT RAISE(ABORT, 'seeded audit failure'); END"
    );
  });
  fakes.deleteAnswers.push({ status: 502 });
  const result = await stub().mint(await mintRequest());
  expect(result).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  const retained = await runInDurableObject(stub(), (_instance, state) => ({
    row: state.storage.sql
      .exec<{ state: string; sealed_token: string | null }>(
        'SELECT state, sealed_token FROM github_app_token'
      )
      .one(),
    backoff: state.storage.kv.get('github-token-revoke-backoff'),
    sealed: sealedCount(state),
  }));
  expect(retained.row.state).toBe('failed');
  expect(retained.row.sealed_token).not.toBeNull();
  expect(retained.row.sealed_token).not.toContain('fixture-installation-value-1');
  expect(retained.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
  expect(retained.sealed).toBe(1);

  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.sql.exec('DROP TRIGGER seed_audit_failure');
  });
  vi.setSystemTime(start + 60_001);
  await runDurableObjectAlarm(stub());
  const recovered = await runInDurableObject(stub(), (_instance, state) => ({
    sealed: sealedCount(state),
    backoff: state.storage.kv.get('github-token-revoke-backoff'),
  }));
  expect(recovered).toEqual({ sealed: 0, backoff: undefined });
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
});

it('retains a token when the deadline passes after its minted audit row and retries after a 502', async () => {
  const start = 1_800_220_000_000;
  const late = start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + 1_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  const encryptSpy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => {
    vi.setSystemTime(late);
    return await encrypt(...args);
  });
  fakes.deleteAnswers.push({ status: 502 });
  try {
    const result = await stub().mint(await mintRequest());
    expect(result).toEqual({
      status: 'unavailable',
      retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
    });
  } finally {
    encryptSpy.mockRestore();
  }
  const audit = await runInDurableObject(stub(), (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(
        row =>
          JSON.parse(row.event) as {
            type: string;
            data?: { attributes?: { problem?: string } };
          }
      )
  );
  expect(audit.map(event => event.type)).toEqual([
    'ai.kilo.sts.github_app_token.minted',
    'ai.kilo.sts.github_app_token.mint_failed',
  ]);
  expect(audit[1]?.data?.attributes?.problem).toBe('aborted after the minted audit row');
  const retained = await runInDurableObject(stub(), (_instance, state) => ({
    row: state.storage.sql
      .exec<{ state: string; sealed_token: string | null }>(
        'SELECT state, sealed_token FROM github_app_token'
      )
      .one(),
    backoff: state.storage.kv.get('github-token-revoke-backoff'),
  }));
  expect(retained.row.state).toBe('failed');
  expect(retained.row.sealed_token).not.toBeNull();
  expect(retained.backoff).toEqual({ until: late + 60_000, consecutiveFailures: 1 });

  vi.setSystemTime(late + 60_001);
  await runDurableObjectAlarm(stub());
  const deletes = fakes.calls.filter(call => call.method === 'DELETE');
  expect(deletes).toHaveLength(2);
  const recovered = await runInDurableObject(stub(), (_instance, state) => ({
    sealed: sealedCount(state),
    backoff: state.storage.kv.get('github-token-revoke-backoff'),
  }));
  expect(recovered).toEqual({ sealed: 0, backoff: undefined });
});

it('retries sealing once when retention is needed after the initial seal fails', async () => {
  const start = 1_800_230_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const encryptSpy = vi
    .spyOn(crypto.subtle, 'encrypt')
    .mockRejectedValueOnce(new Error('seeded seal failure'));
  fakes.deleteAnswers.push({ status: 502 });
  try {
    const result = await stub().mint(await mintRequest());
    expect(result).toEqual({
      status: 'unavailable',
      retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
    });
  } finally {
    encryptSpy.mockRestore();
  }
  const retained = await runInDurableObject(stub(), (_instance, state) => ({
    row: state.storage.sql
      .exec<{
        state: string;
        policy_identity_digest: string | null;
        expires_at: number;
        sealed_token: string | null;
      }>('SELECT state, policy_identity_digest, expires_at, sealed_token FROM github_app_token')
      .one(),
    backoff: state.storage.kv.get('github-token-revoke-backoff'),
  }));
  expect(retained.row.state).toBe('failed');
  expect(retained.row.policy_identity_digest).toBeNull();
  expect(retained.row.expires_at).toBe(start + 3_600_000);
  expect(retained.row.sealed_token).not.toBeNull();
  expect(retained.row.sealed_token).not.toContain('fixture-installation-value-1');
  expect(retained.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);

  vi.setSystemTime(start + 60_001);
  await runDurableObjectAlarm(stub());
  const recovered = await runInDurableObject(stub(), (_instance, state) => ({
    sealed: sealedCount(state),
    backoff: state.storage.kv.get('github-token-revoke-backoff'),
  }));
  expect(recovered).toEqual({ sealed: 0, backoff: undefined });
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
});

it('clears a created token immediately when a non-relay 401 confirms it is already revoked', async () => {
  const start = 1_800_240_000_000;
  const late = start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + 1_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fakes.onCreate = async () => {
    vi.setSystemTime(late);
  };
  fakes.deleteAnswers.push({ status: 401 });
  const result = await stub().mint(await mintRequest());
  expect(result).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  const snapshot = async () =>
    await runInDurableObject(stub(), async (_instance, state) => ({
      row: state.storage.sql
        .exec<{ state: string; sealed_token: string | null }>(
          'SELECT state, sealed_token FROM github_app_token'
        )
        .one(),
      backoff: state.storage.kv.get('github-token-revoke-backoff'),
      sealed: sealedCount(state),
      alarm: await state.storage.getAlarm(),
    }));
  const afterFailure = await snapshot();
  expect(afterFailure.row).toEqual({ state: 'failed', sealed_token: null });
  expect(afterFailure.backoff).toBeUndefined();
  expect(afterFailure.sealed).toBe(0);
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);

  vi.setSystemTime(late + 60_001);
  await runDurableObjectAlarm(stub());
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  expect((await snapshot()).sealed).toBe(0);
});

it('honors a 429 Retry-After window before retrying a retained created token', async () => {
  const start = 1_800_245_000_000;
  const late = start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + 1_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fakes.onCreate = async () => {
    vi.setSystemTime(late);
  };
  fakes.deleteAnswers.push({ status: 429, headers: { 'retry-after': '120' } });
  const result = await stub().mint(await mintRequest());
  expect(result).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  const snapshot = async () =>
    await runInDurableObject(stub(), async (_instance, state) => ({
      row: state.storage.sql
        .exec<{ state: string; sealed_token: string | null }>(
          'SELECT state, sealed_token FROM github_app_token'
        )
        .one(),
      backoff: state.storage.kv.get('github-token-revoke-backoff'),
      sealed: sealedCount(state),
      alarm: await state.storage.getAlarm(),
    }));
  const afterFailure = await snapshot();
  expect(afterFailure.row.state).toBe('failed');
  expect(afterFailure.row.sealed_token).not.toBeNull();
  expect(afterFailure.backoff).toEqual({ until: late + 120_000, consecutiveFailures: 1 });
  expect(afterFailure.sealed).toBe(1);
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);

  await runInDurableObject(stub(), (_instance, state) => {
    clearAuditRows(state);
  });
  vi.setSystemTime(late + 60_001);
  await runDurableObjectAlarm(stub());
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  expect((await snapshot()).sealed).toBe(1);
  expect(await coldStartAlarm()).toBe(late + 120_000);

  vi.setSystemTime(late + 120_001);
  await runDurableObjectAlarm(stub());
  const deletes = fakes.calls.filter(call => call.method === 'DELETE');
  expect(deletes).toHaveLength(2);
  const recovered = await snapshot();
  expect(recovered.row.sealed_token).toBeNull();
  expect(recovered.backoff).toBeUndefined();
  expect(recovered.sealed).toBe(0);
});

it('retains a created token across a non-transient 403 without escalating shared backoff', async () => {
  const start = 1_800_247_000_000;
  const late = start + GITHUB_APP_TOKEN_MINT_BUDGET_MS + 1_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fakes.onCreate = async () => {
    vi.setSystemTime(late);
  };
  fakes.deleteAnswers.push({ status: 403 });
  const result = await stub().mint(await mintRequest());
  expect(result).toEqual({
    status: 'unavailable',
    retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  });
  const snapshot = async () =>
    await runInDurableObject(stub(), async (_instance, state) => ({
      row: state.storage.sql
        .exec<{ state: string; sealed_token: string | null }>(
          'SELECT state, sealed_token FROM github_app_token'
        )
        .one(),
      backoff: state.storage.kv.get('github-token-revoke-backoff'),
      cursor: state.storage.kv.get('github-token-revoke-cursor'),
      sealed: sealedCount(state),
      alarm: await state.storage.getAlarm(),
    }));
  const afterFailure = await snapshot();
  expect(afterFailure.row.state).toBe('failed');
  expect(afterFailure.row.sealed_token).not.toBeNull();
  expect(afterFailure.backoff).toBeUndefined();
  expect(afterFailure.cursor).toBeUndefined();
  expect(afterFailure.sealed).toBe(1);
  expect(afterFailure.alarm).not.toBeNull();
  expect(afterFailure.alarm).toBeLessThanOrEqual(late + 60_000);
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);

  await runInDurableObject(stub(), (_instance, state) => {
    clearAuditRows(state);
  });
  const retryAt = afterFailure.alarm ?? late + 60_000;
  vi.setSystemTime(retryAt + 1);
  await runDurableObjectAlarm(stub());
  const recovered = await snapshot();
  expect(recovered.row.sealed_token).toBeNull();
  expect(recovered.backoff).toBeUndefined();
  expect(recovered.sealed).toBe(0);
  expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
});

it('skips an in-flight pending slot during a concurrent alarm and revokes the orphaned row after a cold restart', async () => {
  const start = 1_800_250_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const originalAppend = AuditLog.prototype.append;
  const appendSpy = vi.spyOn(AuditLog.prototype, 'append').mockImplementation(async function (
    this: AuditLog,
    stream: string,
    event: Parameters<AuditLog['append']>[1]
  ) {
    if (event.type === 'ai.kilo.sts.github_app_token.minted') {
      entered.resolve();
      await release.promise;
    }
    return originalAppend.call(this, stream, event);
  });
  try {
    const observed = await runInDurableObject(stub(), async (instance, state) => {
      const pending = instance.mint(await mintRequest());
      pending.catch(() => undefined);
      await entered.promise;
      const during = state.storage.sql
        .exec<{
          state: string;
          sealed_token: string | null;
          policy_identity_digest: string | null;
        }>('SELECT state, sealed_token, policy_identity_digest FROM github_app_token')
        .one();
      await instance.alarm();
      const afterAlarm = state.storage.sql
        .exec<{ state: string; sealed_token: string | null }>(
          'SELECT state, sealed_token FROM github_app_token'
        )
        .one();
      return {
        during,
        afterAlarm,
        deletes: fakes.calls.filter(call => call.method === 'DELETE').length,
      };
    });
    expect(observed.during.state).toBe('pending');
    expect(observed.during.sealed_token).not.toBeNull();
    expect(observed.during.policy_identity_digest).toBeNull();
    expect(observed.deletes).toBe(0);
    expect(observed.afterAlarm.state).toBe('pending');
    expect(observed.afterAlarm.sealed_token).toBe(observed.during.sealed_token);

    await restart();
    await runDurableObjectAlarm(stub());
    const recovered = await runInDurableObject(stub(), (_instance, state) => ({
      row: state.storage.sql
        .exec<{ state: string; sealed_token: string | null }>(
          'SELECT state, sealed_token FROM github_app_token'
        )
        .one(),
      sealed: sealedCount(state),
    }));
    expect(fakes.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
    expect(recovered.row.sealed_token).toBeNull();
    expect(recovered.sealed).toBe(0);
  } finally {
    release.resolve();
    appendSpy.mockRestore();
  }
});

it('keeps the revocation cursor at its prior value while the due SQL batch is in flight', async () => {
  const start = 1_800_260_000_000;
  const mid = start + RELAY_DELAY_MS;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mintToken();
  await replicateSealedRevocation(MAX_REVOKES_PER_ALARM + 2);
  await runInDurableObject(stub(), async (_instance, state) => {
    clearAuditRows(state);
    state.storage.kv.put('github-token-revoke-cursor', 'sql:1');
    await state.storage.deleteAlarm();
  });
  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fakes.onDelete = async () => {
    entered.resolve();
    await release.promise;
  };
  vi.setSystemTime(mid);
  const observed = await runInDurableObject(stub(), async (instance, state) => {
    const alarmPromise = instance.alarm();
    await entered.promise;
    const duringCursor = state.storage.kv.get('github-token-revoke-cursor');
    release.resolve();
    await alarmPromise;
    return {
      duringCursor,
      cursor: state.storage.kv.get('github-token-revoke-cursor'),
      sealed: sealedCount(state),
      alarm: await state.storage.getAlarm(),
    };
  });
  expect(observed).toEqual({
    duringCursor: 'sql:1',
    cursor: 'sql:6',
    sealed: 2,
    alarm: mid + 1_000,
  });
});

it('retries the full SQL revocation batch after clearing sealed tokens fails', async () => {
  const start = 1_800_270_000_000;
  const mid = start + RELAY_DELAY_MS;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mintToken();
  await replicateSealedRevocation(MAX_REVOKES_PER_ALARM + 2);
  await runInDurableObject(stub(), async (_instance, state) => {
    clearAuditRows(state);
    await state.storage.deleteAlarm();
  });
  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  vi.setSystemTime(mid);
  const failed = await runInDurableObject(stub(), async (instance, state) => {
    type SqlExec = DurableObjectState['storage']['sql']['exec'];
    const originalExec = state.storage.sql.exec.bind(state.storage.sql);
    let clearAttempts = 0;
    const allClearAttempts = Promise.withResolvers<void>();
    state.storage.sql.exec = ((query: string, ...params: unknown[]) => {
      if (
        /\bupdate\b/i.test(query) &&
        query.includes('github_app_token') &&
        query.includes('sealed_token')
      ) {
        clearAttempts += 1;
        if (clearAttempts === MAX_REVOKES_PER_ALARM) allClearAttempts.resolve();
        throw new Error('seeded sql clear failure');
      }
      return originalExec(query, ...params);
    }) as SqlExec;
    let threw = false;
    try {
      await instance.alarm();
    } catch {
      threw = true;
    }
    await allClearAttempts.promise;
    const snapshot = {
      cursor: state.storage.kv.get('github-token-revoke-cursor'),
      sealed: sealedCount(state),
    };
    state.storage.sql.exec = originalExec;
    return { threw, ...snapshot };
  });
  expect(failed).toEqual({ threw: true, cursor: undefined, sealed: MAX_REVOKES_PER_ALARM + 2 });

  vi.setSystemTime(mid + 1_001);
  const firstRetry = await runInDurableObject(stub(), async (instance, state) => {
    await instance.alarm();
    return {
      cursor: state.storage.kv.get('github-token-revoke-cursor'),
      sealed: sealedCount(state),
      alarm: await state.storage.getAlarm(),
    };
  });
  expect(firstRetry).toEqual({
    cursor: `sql:${MAX_REVOKES_PER_ALARM}`,
    sealed: 2,
    alarm: mid + 2_001,
  });

  vi.setSystemTime(mid + 2_002);
  const recovered = await runInDurableObject(stub(), async (instance, state) => {
    await instance.alarm();
    return {
      cursor: state.storage.kv.get('github-token-revoke-cursor'),
      sealed: sealedCount(state),
    };
  });
  expect(recovered).toEqual({ cursor: undefined, sealed: 0 });
});

it('retries the full legacy KV revocation batch after a sidecar delete fails', async () => {
  const start = 1_800_280_000_000;
  const mid = start + RELAY_DELAY_MS;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const fakes = installFakes(keyPem);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await mintToken();
  const keys = Array.from(
    { length: MAX_REVOKES_PER_ALARM + 1 },
    (_, index) => `github-token-revoke:legacy-${index}`
  );
  await runInDurableObject(stub(), async (_instance, state) => {
    const legacy = extractLegacySealedRevocation(state);
    clearAuditRows(state);
    for (const key of keys) state.storage.kv.put(key, legacy);
    await state.storage.deleteAlarm();
  });
  GithubAppTokenDO.policyIndexOverride = withoutGrant(policyIndex);
  const deletesEntered = Promise.withResolvers<void>();
  const releaseDeletes = Promise.withResolvers<void>();
  let deleteCalls = 0;
  fakes.onDelete = async () => {
    deleteCalls += 1;
    if (deleteCalls === MAX_REVOKES_PER_ALARM) deletesEntered.resolve();
    await releaseDeletes.promise;
  };
  vi.setSystemTime(mid);
  const failed = await runInDurableObject(stub(), async (instance, state) => {
    const originalDelete = state.storage.kv.delete.bind(state.storage.kv);
    let sidecarDeleteAttempts = 0;
    const allSidecarDeletes = Promise.withResolvers<void>();
    const deleteSpy = vi.spyOn(state.storage.kv, 'delete').mockImplementation((key: string) => {
      if (key.startsWith('github-token-revoke:')) {
        sidecarDeleteAttempts += 1;
        if (sidecarDeleteAttempts === MAX_REVOKES_PER_ALARM) allSidecarDeletes.resolve();
        throw new Error('seeded legacy sidecar delete failure');
      }
      return originalDelete(key);
    });
    const alarmPromise = instance.alarm();
    await deletesEntered.promise;
    const duringCursor = state.storage.kv.get('github-token-revoke-cursor');
    releaseDeletes.resolve();
    let threw = false;
    try {
      await alarmPromise;
    } catch {
      threw = true;
    }
    await allSidecarDeletes.promise;
    const snapshot = {
      cursor: state.storage.kv.get('github-token-revoke-cursor'),
      sealed: sealedCount(state),
    };
    deleteSpy.mockRestore();
    return { threw, duringCursor, ...snapshot };
  });
  expect(failed).toEqual({
    threw: true,
    duringCursor: undefined,
    cursor: undefined,
    sealed: MAX_REVOKES_PER_ALARM + 1,
  });
  fakes.onDelete = null;

  vi.setSystemTime(mid + 1_001);
  const firstRetry = await runInDurableObject(stub(), async (instance, state) => {
    await instance.alarm();
    return {
      cursor: state.storage.kv.get('github-token-revoke-cursor'),
      sealed: sealedCount(state),
    };
  });
  expect(firstRetry).toEqual({
    cursor: keys[MAX_REVOKES_PER_ALARM - 1],
    sealed: 1,
  });

  vi.setSystemTime(mid + 2_002);
  const recovered = await runInDurableObject(stub(), async (instance, state) => {
    await instance.alarm();
    return {
      cursor: state.storage.kv.get('github-token-revoke-cursor'),
      sealed: sealedCount(state),
    };
  });
  expect(recovered).toEqual({ cursor: undefined, sealed: 0 });
});
