import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { decodeJwt } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import {
  CLOUDFLARE_DEPLOY_PINS,
  DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
  DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING,
  DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS,
  DEPLOY_TOKEN_MINT_BUDGET_MS,
  DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
  MINTING_FOLDER,
  type CloudflareDeployPins,
} from '../../src/constants';
import { serveDeployToken } from '../../src/deploy-tokens/serve';
import { selectDeployTokenScriptTags } from '../../src/deploy-tokens/script-selection';
import {
  DeployTokenDO,
  type DeployTokenMintRequest,
  type DeployTokenRevokeOutcome,
  type DeployTokenRevokeRequest,
} from '../../src/dos/DeployTokenDO';
import { getDeployTokenStub } from '../../src/dos/stubs';
import { policyIndex } from '../../src/policy';
import type { CloudflareDeployGrant } from '../../src/policy/schema';
import { failManagerSigning } from './manager-signer-faults';
import { signToken } from './support';
import { config, env, fixtureIdentityDigest } from './test-env';
import {
  ACCOUNT_ID,
  CALLER,
  CONTAINERS_GROUP,
  D1_GROUP,
  DEPLOY_WORKFLOW,
  JOB_CLAIMS,
  MORE_ZONES,
  MINTING_CREDENTIAL,
  OTHER_CLAIMS,
  OTHER_PAIRED_TAG,
  OTHER_SCRIPT_TAG,
  PAIRED_TAG,
  PER_WORKER_GROUP,
  PLAIN_WORKFLOW,
  PRODUCTION_FIXTURE_ENV,
  ROUTES_GROUP,
  RUNS_WORKFLOW,
  SCRIPTED_WORKFLOW,
  SCRIPTS_GROUP,
  SCRIPT_TAG,
  TEST_PINS,
  ZONE_ID,
  advanceClock,
  alarmNow,
  authority,
  bouncerGrant,
  cloudflareIso,
  consoleText,
  credentialHold,
  deployTokenEvents,
  flushedDenials,
  github,
  grantIndex,
  installFakes,
  intendedScriptsOf,
  issued,
  mint,
  mintWithProductionPolicy,
  pairedClaims,
  pending,
  post,
  revoke,
  runsClaims,
  scriptedClaims,
  shippedGrant,
  sqlInObject,
  storedText,
  tokenEvents,
  windowCheckOf,
  type FakePolicy,
} from './helpers/deploy-token';

describe('mint', () => {
  it('gives a deploy job a 1-hour token with its permission set and audits it without the value', async () => {
    const cloudflare = installFakes(github);
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    const before = Date.now();
    const { status, result, response } = await mint();
    expect(status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const token = issued(result);
    expect(token).toMatchObject({
      token: 'cfat_synthetic-deploy-token-1',
      ttlSeconds: 3600,
      permissionSet: 'bouncer-deploy',
    });

    const [create] = cloudflare.creates();
    expect(cloudflare.creates()).toHaveLength(1);
    expect(create.path).toBe(`/accounts/${ACCOUNT_ID}/tokens`);
    expect(create.authorization).toBe(`Bearer ${MINTING_CREDENTIAL}`);
    const body = create.body as {
      name: string;
      not_before: string;
      expires_on: string;
      policies: unknown;
    };
    expect(body.name).toMatch(/^sts-development-ci-deploy-bouncer-9001-\d+$/);
    expect(body.policies).toEqual([
      {
        effect: 'allow',
        permission_groups: [{ id: D1_GROUP }, { id: CONTAINERS_GROUP }],
        resources: { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: '*' },
      },
      {
        effect: 'allow',
        permission_groups: [{ id: ROUTES_GROUP }],
        resources: { [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*' },
      },
    ]);
    const notBefore = Date.parse(body.not_before);
    const expiresOn = Date.parse(body.expires_on);
    expect(notBefore).toBeGreaterThanOrEqual(before - 1000);
    expect(notBefore).toBeLessThanOrEqual(Date.now());
    expect(expiresOn - notBefore).toBeGreaterThan(3600_000 - 1000);
    expect(expiresOn - notBefore).toBeLessThanOrEqual(3600_000);
    expect(Date.parse(token.expiresAt)).toBe(expiresOn);

    // The minting credential is read from /ci/minting itself, nothing below it.
    expect(cloudflare.manager.reads).toHaveLength(1);
    expect(cloudflare.manager.reads[0].searchParams.get('secretPath')).toBe(MINTING_FOLDER);
    expect(cloudflare.manager.reads[0].searchParams.get('recursive')).toBe('false');

    // That read logs in as the dedicated minting identity, not the refresher.
    expect(cloudflare.manager.loginBodies).toHaveLength(1);
    const login = cloudflare.manager.loginBodies[0];
    if (typeof login !== 'object' || login === null || !('jwt' in login)) {
      throw new Error('login body did not carry a JWT');
    }
    expect(login).toMatchObject({ identityId: 'test-minting-identity-id' });
    expect(decodeJwt(String(login.jwt))).toMatchObject({
      iss: `${config.issuer}/manager-auth`,
      aud: 'https://manager.sts-test.invalid/identities/test-minting-identity-id',
      sub: 'sts:development:minting',
    });

    const events = await tokenEvents();
    expect(events.map(event => event.type)).toEqual(['ai.kilo.sts.deploy_token.minted']);
    expect(events[0].data.attributes).toEqual({
      workload: 'ci-deploy-bouncer',
      environment: 'development',
      identity: 'github',
      channel: 'http',
      provider: 'cloudflare',
      permissionSet: 'bouncer-deploy',
      tokenId: token.tokenId,
      tokenName: body.name,
      ttlSeconds: 3600,
      expiresAt: token.expiresAt,
      permissionGroups: [D1_GROUP, CONTAINERS_GROUP, ROUTES_GROUP],
      zones: [ZONE_ID],
      intendedScripts: ['bouncer', 'bouncer-watch'],
      jobWorkflowRef: DEPLOY_WORKFLOW,
      runId: '9001',
      runAttempt: '1',
    });
    const stored = await storedText();
    expect(stored).not.toContain('cfat_synthetic');
    expect(stored).not.toContain(MINTING_CREDENTIAL);
    const logged = consoleText(spies);
    expect(logged).not.toContain('cfat_synthetic');
    expect(logged).not.toContain(MINTING_CREDENTIAL);
  });

  it('accepts an empty body or {}, and refuses any field', async () => {
    const cloudflare = installFakes(github);
    expect((await mint(JOB_CLAIMS, '{}')).status).toBe(200);
    expect((await mint(JOB_CLAIMS, '{"ttlSeconds":86400}')).result).toEqual({
      status: 'invalid_request',
    });
    expect(cloudflare.creates()).toHaveLength(1);
  });

  it('scopes a token to the one Worker the request names, replacing the account-wide script group', async () => {
    const cloudflare = installFakes(github);
    const { status, result } = await mint(scriptedClaims(), '{"script":"bouncer"}');
    expect(status).toBe(200);
    expect(issued(result).permissionSet).toBe('bouncer-deploy');
    const [create] = cloudflare.creates();
    const body = create.body as { policies: unknown };
    expect(body.policies).toEqual([
      {
        effect: 'allow',
        permission_groups: [{ id: CONTAINERS_GROUP }],
        resources: { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: '*' },
      },
      {
        effect: 'allow',
        permission_groups: [{ id: PER_WORKER_GROUP }],
        resources: {
          [`com.cloudflare.api.account.${ACCOUNT_ID}`]: {
            [`com.cloudflare.edge.worker.script.${SCRIPT_TAG}`]: '*',
          },
        },
      },
      {
        effect: 'allow',
        permission_groups: [{ id: ROUTES_GROUP }],
        resources: { [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*' },
      },
    ]);
    // The account-wide group appears nowhere: neither as a group nor as a resource.
    expect(JSON.stringify(body.policies)).not.toContain(SCRIPTS_GROUP);
    const [minted] = await deployTokenEvents('minted');
    expect(minted.data.attributes).toMatchObject({
      script: 'bouncer',
      permissionGroups: [CONTAINERS_GROUP, PER_WORKER_GROUP, ROUTES_GROUP],
    });
  });

  it('scopes an omitted script to exactly the opted-in pair, and a named script to one Worker', async () => {
    const cloudflare = installFakes(github);
    const all = await mint(pairedClaims(), '{}');
    const one = await mint(pairedClaims(), '{"script":"bouncer-watch"}');
    expect([all.status, one.status]).toEqual([200, 200]);
    expect(cloudflare.creates().map(call => call.body)).toEqual([
      expect.objectContaining({
        policies: expectedPolicies({
          [`com.cloudflare.edge.worker.script.${PAIRED_TAG}`]: '*',
          [`com.cloudflare.edge.worker.script.${OTHER_PAIRED_TAG}`]: '*',
        }),
      }),
      expect.objectContaining({
        policies: expectedPolicies({
          [`com.cloudflare.edge.worker.script.${OTHER_PAIRED_TAG}`]: '*',
        }),
      }),
    ]);

    expect(await intendedScriptsOf(issued(all.result).tokenId)).toEqual([
      'bouncer',
      'bouncer-watch',
    ]);
    expect(await intendedScriptsOf(issued(one.result).tokenId)).toEqual(['bouncer-watch']);
    const minted = await deployTokenEvents('minted');
    expect(minted.map(event => event.data.attributes.permissionGroups)).toEqual([
      [CONTAINERS_GROUP, PER_WORKER_GROUP, ROUTES_GROUP],
      [CONTAINERS_GROUP, PER_WORKER_GROUP, ROUTES_GROUP],
    ]);

    function expectedPolicies(scripts: Record<string, string>) {
      return [
        {
          effect: 'allow',
          permission_groups: [{ id: CONTAINERS_GROUP }],
          resources: { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: '*' },
        },
        {
          effect: 'allow',
          permission_groups: [{ id: PER_WORKER_GROUP }],
          resources: { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: scripts },
        },
        {
          effect: 'allow',
          permission_groups: [{ id: ROUTES_GROUP }],
          resources: { [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*' },
        },
      ];
    }
  });

  it('sends the Bouncer opt-in to a stale mint object without changing the legacy RPC grant', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const oldMint = vi
      .spyOn(DeployTokenDO.prototype, 'mint')
      .mockImplementation(async ({ grant }) => {
        if (Object.hasOwn(grant, 'allowAllScripts')) {
          throw new Error('unknown field in strict RPC schema');
        }
        return {
          status: 'minted',
          token: 'fixture-token',
          tokenId: 'e'.repeat(32),
          expiresAt: Date.now() + 900_000,
          ttlSeconds: 900,
        };
      });
    const issue = (workload: string, jobWorkflowRef: string, request: { script?: string } = {}) =>
      serveDeployToken(
        env,
        { ...config, environment: 'production' },
        {
          caller: { workload, identity: 'github', run: { jobWorkflowRef, runId: '1' }, claims: {} },
          request,
          policies: policyIndex,
          waitUntil: promise => pending.push(promise),
        }
      );

    expect(
      await issue(
        'ci-deploy-bouncer',
        'Kilo-Org/bouncer/.github/workflows/deploy.yml@refs/heads/main'
      )
    ).toMatchObject({ status: 'unavailable' });
    expect(
      await issue(
        'ci-deploy-sts',
        'Kilo-Org/cloud/.github/workflows/deploy-sts.yml@refs/heads/main',
        { script: 'sts' }
      )
    ).toMatchObject({ status: 'ok' });
    expect(oldMint.mock.calls[0]?.[0].grant.allowAllScripts).toBe(true);
    expect(oldMint.mock.calls[1]?.[0].grant).not.toHaveProperty('allowAllScripts');
  });

  it('selects deploy-token script tags according to the grant scope, rejecting drift', () => {
    const scoped = { scriptTags: { bouncer: SCRIPT_TAG } };
    const optedIn = {
      scriptTags: { bouncer: SCRIPT_TAG, web: OTHER_SCRIPT_TAG },
      allowAllScripts: true as const,
    };
    expect(selectDeployTokenScriptTags({}, undefined)).toEqual({
      ok: true,
      selectedTags: undefined,
    });
    expect(selectDeployTokenScriptTags({}, 'bouncer')).toEqual({
      ok: false,
      reason: 'script_not_allowed',
    });
    expect(selectDeployTokenScriptTags(scoped, 'bouncer')).toEqual({
      ok: true,
      selectedTags: [SCRIPT_TAG],
    });
    expect(selectDeployTokenScriptTags(scoped, 'toString')).toEqual({
      ok: false,
      reason: 'script_not_allowed',
    });
    expect(selectDeployTokenScriptTags(scoped, undefined)).toEqual({
      ok: false,
      reason: 'script_not_allowed',
    });
    expect(selectDeployTokenScriptTags(optedIn, undefined)).toEqual({
      ok: true,
      selectedTags: [SCRIPT_TAG, OTHER_SCRIPT_TAG],
    });
    expect(selectDeployTokenScriptTags({ scriptTags: { bouncer: '' } }, 'bouncer')).toEqual({
      ok: false,
      reason: 'script_not_allowed',
    });
  });

  it('refuses a named script on an unscoped grant without calling the deploy-token object', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const mintSpy = vi.spyOn(DeployTokenDO.prototype, 'mint');
    const { status, result } = await mint(JOB_CLAIMS, '{"script":"bouncer"}');
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'script_not_allowed' });
    expect(mintSpy).not.toHaveBeenCalled();
    expect(cloudflare.calls).toEqual([]);
    const denials = (await flushedDenials()).map(event => event.data.attributes);
    expect(denials.map(attributes => attributes.reason)).toEqual(['script_not_allowed']);
  });

  it('refuses an unscoped mint on a policy that maps scripts, with no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The grant maps both Workers to tags, so only a per-Worker mint is possible: an omitted
    // script must never fall back to the account-wide Workers Scripts Write set.
    const { status, result } = await mint(scriptedClaims(), '{}');
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'script_not_allowed' });
    expect(cloudflare.calls).toEqual([]);
    const denials = (await flushedDenials()).map(event => event.data.attributes);
    expect(denials.map(attributes => attributes.reason)).toEqual(['script_not_allowed']);
  });

  it('mints the account-wide permission set when the policy maps no scripts', async () => {
    const cloudflare = installFakes(github);
    expect((await mint(JOB_CLAIMS, '{}')).status).toBe(200);
    const body = cloudflare.creates()[0].body as { policies: unknown };
    expect(JSON.stringify(body.policies)).toContain(D1_GROUP);
    expect(JSON.stringify(body.policies)).not.toContain(PER_WORKER_GROUP);
    const [minted] = await deployTokenEvents('minted');
    expect(minted.data.attributes.script).toBeUndefined();
  });

  it('refuses a Worker its grant does not map, with no Cloudflare call and a denial row', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Neither a mapped Worker of a grant without tags, nor a name outside the mapping.
    for (const [claims, script] of [
      [JOB_CLAIMS, 'bouncer'],
      [scriptedClaims(), 'not-a-worker'],
      [pairedClaims(), 'not-a-worker'],
    ] as const) {
      const { status, result } = await mint(claims, JSON.stringify({ script }));
      expect(status).toBe(403);
      expect(result).toEqual({ status: 'denied', reason: 'script_not_allowed' });
      await Promise.all(pending);
    }
    expect(cloudflare.calls).toEqual([]);
    const denials = (await flushedDenials()).map(event => event.data.attributes);
    expect(denials.map(attributes => attributes.reason)).toEqual([
      'script_not_allowed',
      'script_not_allowed',
      'script_not_allowed',
    ]);
  });

  it('deletes a token Cloudflare widens from the named Worker to the whole account', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.editPolicies(policies => {
      policies[1].resources = { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: '*' };
    });
    expect((await mint(scriptedClaims(), '{"script":"bouncer"}')).result).toMatchObject({
      status: 'unavailable',
    });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(0);
    expect((await tokenEvents()).map(event => [event.type, event.data.attributes.cause])).toEqual([
      ['ai.kilo.sts.deploy_token.revoked', 'grant_mismatch'],
    ]);
  });

  it('deletes a pair token Cloudflare widens to a third script', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.editPolicies(policies => {
      const account = `com.cloudflare.api.account.${ACCOUNT_ID}`;
      const resource = policies[1].resources[account];
      if (typeof resource !== 'object') throw new Error('expected two scoped resources');
      policies[1].resources[account] = {
        ...resource,
        [`com.cloudflare.edge.worker.script.${SCRIPT_TAG}`]: '*',
      };
    });
    expect((await mint(pairedClaims(), '{}')).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(0);
    expect((await tokenEvents()).map(event => [event.type, event.data.attributes.cause])).toEqual([
      ['ai.kilo.sts.deploy_token.revoked', 'grant_mismatch'],
    ]);
  });

  it('mints with omitted and matching policy identity digests but refuses a mismatch', async () => {
    const cloudflare = installFakes(github);
    const policy = authority.policies.get('development', 'ci-deploy-scripted');
    const grant = policy?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const stub = getDeployTokenStub(env, config);
    const request: DeployTokenMintRequest = {
      environment: 'development',
      caller: {
        workload: 'ci-deploy-scripted',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
      },
      grant,
      script: 'bouncer',
      requestedAt: Date.now(),
    };
    expect(await stub.mint({ ...request, policyIdentityDigest: 'A'.repeat(43) })).toMatchObject({
      status: 'unavailable',
    });
    expect(cloudflare.calls).toEqual([]);
    expect(await stub.mint(request)).toMatchObject({ status: 'minted' });
    expect(
      await stub.mint({
        ...request,
        caller: { ...request.caller, run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '2' } },
        script: 'bouncer-watch',
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          'development',
          'ci-deploy-scripted'
        ),
      })
    ).toMatchObject({ status: 'minted' });
  });

  it('mints nothing when the caller holds a narrower grant than this object', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const narrowed: CloudflareDeployGrant = {
      ...bouncerGrant(),
      permissionGroups: bouncerGrant().permissionGroups.filter(group => group.id !== D1_GROUP),
    };
    const mintWith = (grant: CloudflareDeployGrant) =>
      getDeployTokenStub(env, config).mint({
        environment: 'development',
        caller: CALLER,
        grant,
        requestedAt: Date.now(),
      });
    expect(await mintWith(narrowed)).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.calls).toEqual([]);
    // List order is not coverage: the same grant in another order still mints.
    const reordered = {
      ...bouncerGrant(),
      permissionGroups: [...bouncerGrant().permissionGroups].reverse(),
    };
    expect(await mintWith(reordered)).toMatchObject({ status: 'minted' });
  });

  it('the object itself refuses a scripted grant that names no script', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const result = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        'ci-deploy-scripted'
      ),
      caller: {
        workload: 'ci-deploy-scripted',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
      },
      grant,
      requestedAt: Date.now(),
    });
    // Refused before any budget or Cloudflare hold; the strict object enforces the same rule
    // as the HTTP route, so a direct RPC cannot mint the account-wide set either.
    expect(result).toEqual({ status: 'refused', reason: 'script_not_allowed' });
    expect(cloudflare.calls).toEqual([]);
  });

  it('refuses a direct mint of a reserved script tag outside its owner, and mints for the owner', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const request = {
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        'ci-deploy-scripted'
      ),
      caller: {
        workload: 'ci-deploy-scripted',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
      },
      grant,
      script: 'bouncer',
      requestedAt: Date.now(),
    } as const;
    // The scripted grant maps SCRIPT_TAG to bouncer; reserving that tag for sts's dedicated
    // workload must refuse this mint before any manager or Cloudflare call, past the loader.
    DeployTokenDO.cloudflareDeployPins = {
      ...TEST_PINS,
      reservedScriptTags: {
        [SCRIPT_TAG]: { script: 'sts', ownerWorkload: 'ci-deploy-sts' },
      },
    };
    try {
      expect(await getDeployTokenStub(env, config).mint(request)).toEqual({
        status: 'refused',
        reason: 'script_not_allowed',
      });
      expect(cloudflare.calls).toEqual([]);
      expect(cloudflare.manager.reads).toEqual([]);
      // The owner workload under a wrong script name is refused too: this workload owns the
      // tag only as `sts`, never as the `bouncer` this mint names.
      DeployTokenDO.cloudflareDeployPins = {
        ...TEST_PINS,
        reservedScriptTags: {
          [SCRIPT_TAG]: { script: 'sts', ownerWorkload: 'ci-deploy-scripted' },
        },
      };
      expect(await getDeployTokenStub(env, config).mint(request)).toEqual({
        status: 'refused',
        reason: 'script_not_allowed',
      });
      expect(cloudflare.calls).toEqual([]);
      expect(cloudflare.manager.reads).toEqual([]);
      // The same tag reserved for this workload under this script name mints cleanly.
      DeployTokenDO.cloudflareDeployPins = {
        ...TEST_PINS,
        reservedScriptTags: {
          [SCRIPT_TAG]: { script: 'bouncer', ownerWorkload: 'ci-deploy-scripted' },
        },
      };
      expect(await getDeployTokenStub(env, config).mint(request)).toMatchObject({
        status: 'minted',
      });
      expect(cloudflare.creates()).toHaveLength(1);
      // A reserved script name outside its owner is refused even when its tag is not reserved.
      DeployTokenDO.cloudflareDeployPins = {
        ...TEST_PINS,
        reservedScriptTags: {
          [OTHER_SCRIPT_TAG]: { script: 'bouncer', ownerWorkload: 'ci-deploy-sts' },
        },
      };
      expect(await getDeployTokenStub(env, config).mint(request)).toEqual({
        status: 'refused',
        reason: 'script_not_allowed',
      });
      expect(cloudflare.creates()).toHaveLength(1);
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
    }
  });

  it('refuses a non-allowlisted account-wide Scripts Write mint with no scriptTags, and still mints for an allowlisted workload', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The loader refuses this grant (`Workers Scripts Write requires scriptTags`); the object
    // must fail closed on it too, past a stale or direct compiled grant, because with no tags
    // selected `deployTokenPolicies` mints that group on resource `*` — every reserved Worker.
    const accountWide: CloudflareDeployGrant = {
      ...bouncerGrant(),
      permissionGroups: [
        ...bouncerGrant().permissionGroups,
        { id: SCRIPTS_GROUP, name: 'Workers Scripts Write', scope: 'account' },
      ],
    };
    expect(accountWide.scriptTags).toBeUndefined();
    DeployTokenDO.policyIndexOverride = grantIndex(accountWide);
    try {
      expect(
        await getDeployTokenStub(env, config).mint({
          environment: 'development',
          caller: { ...CALLER },
          grant: accountWide,
          requestedAt: Date.now(),
        })
      ).toEqual({ status: 'refused', reason: 'script_not_allowed' });
      expect(cloudflare.calls).toEqual([]);
      expect(cloudflare.manager.reads).toEqual([]);
      // No workload is exempt: even formerly allowlisted workloads fail closed without scriptTags.
      const bouncer = authority.policies.get('development', 'ci-deploy-bouncer');
      if (bouncer === null) throw new Error('no bouncer policy');
      DeployTokenDO.policyIndexOverride = {
        ...authority.policies,
        get: (environment, workload) =>
          workload === 'ci-deploy-kilo-bench' && environment === 'development'
            ? { ...bouncer, workload: 'ci-deploy-kilo-bench', dynamic: [accountWide] }
            : authority.policies.get(environment, workload),
      };
      expect(
        await getDeployTokenStub(env, config).mint({
          environment: 'development',
          caller: { ...CALLER, workload: 'ci-deploy-kilo-bench' },
          grant: accountWide,
          requestedAt: Date.now(),
        })
      ).toEqual({ status: 'refused', reason: 'script_not_allowed' });
      expect(cloudflare.creates()).toHaveLength(0);
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('refuses a workload with no compiled deploy grant, never falling back to the request grant', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      caller: {
        workload: 'ci-deploy-unknown',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: DEPLOY_WORKFLOW, runId: '1' },
      },
      grant: bouncerGrant(),
      requestedAt: Date.now(),
    });
    expect(result).toEqual({ status: 'refused', reason: 'grant_not_allowed' });
    expect(cloudflare.calls).toEqual([]);
  });

  it('ignores a stale grant for a bundled workload and refuses an unmapped Worker', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // An older HTTP isolate still carries a script tag from before the Worker left the policy.
    // The object's own compiled ci-deploy-cloud policy maps no tag for `bouncer`, so the stale
    // grant can never widen the mint back to a Worker the policy no longer names.
    const staleGrant: CloudflareDeployGrant = {
      ...bouncerGrant(),
      intendedScripts: ['bouncer'],
      scriptTags: { bouncer: SCRIPT_TAG },
    };
    // This test reads the shipped production policies, not the synthetic development index.
    DeployTokenDO.policyIndexOverride = null;
    try {
      const result = await runInDurableObject(
        getDeployTokenStub(env, config),
        async (_instance, state) =>
          mintWithProductionPolicy(state, {
            environment: 'production',
            policyIdentityDigest: await fixtureIdentityDigest(
              policyIndex,
              'production',
              'ci-deploy-cloud'
            ),
            caller: {
              workload: 'ci-deploy-cloud',
              identity: 'github',
              channel: 'http',
              run: {
                jobWorkflowRef:
                  'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
                runId: '1',
              },
            },
            grant: staleGrant,
            script: 'bouncer',
            requestedAt: Date.now(),
          })
      );
      expect(result).toEqual({ status: 'refused', reason: 'script_not_allowed' });
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.calls).toEqual([]);
  });

  it('refuses a scoped mint for sts, uts or uts-feed outside their dedicated identities', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The shipped pins and policies stay for this test only: every other mint here runs with
    // TEST_PINS and the synthetic development index.
    DeployTokenDO.cloudflareDeployPins = CLOUDFLARE_DEPLOY_PINS;
    DeployTokenDO.policyIndexOverride = null;
    try {
      const mint = (workload: string, script?: string) =>
        runInDurableObject(getDeployTokenStub(env, config), async (_instance, state) =>
          mintWithProductionPolicy(state, {
            environment: 'production',
            policyIdentityDigest: await fixtureIdentityDigest(policyIndex, 'production', workload),
            caller: {
              workload,
              identity: 'github',
              channel: 'http',
              run: {
                jobWorkflowRef:
                  'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
                runId: '1',
              },
            },
            grant: shippedGrant(workload),
            ...(script === undefined ? {} : { script }),
            requestedAt: Date.now(),
          })
        );
      for (const workload of [
        'ci-deploy-cloud',
        'ci-deploy-sts',
        'ci-deploy-uts',
        'ci-deploy-uts-feed',
      ]) {
        expect(await mint(workload), workload).toEqual({
          status: 'refused',
          reason: 'script_not_allowed',
        });
      }

      // The shared deploy identity maps none of the dedicated Workers, so naming one fails
      // closed instead of falling back to the account-wide Workers Scripts Write set.
      for (const script of ['sts', 'uts', 'uts-feed']) {
        expect(await mint('ci-deploy-cloud', script)).toEqual({
          status: 'refused',
          reason: 'script_not_allowed',
        });
      }
      // Each dedicated identity mints only for the one Worker its policy maps.
      for (const [workload, mine] of [
        ['ci-deploy-sts', 'sts'],
        ['ci-deploy-uts', 'uts'],
        ['ci-deploy-uts-feed', 'uts-feed'],
      ]) {
        for (const script of ['sts', 'uts', 'uts-feed'].filter(other => other !== mine)) {
          expect(await mint(workload, script), `${workload} ${script}`).toEqual({
            status: 'refused',
            reason: 'script_not_allowed',
          });
        }
      }
      expect(cloudflare.calls).toEqual([]);
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('refuses an inherited object key as a Worker name, with no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { status, result } = await mint(scriptedClaims(), '{"script":"constructor"}');
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'script_not_allowed' });
    expect(cloudflare.calls).toEqual([]);
  });

  it('answers a permanent script refusal before a Cloudflare rate hold', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setCreateStatus(429);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    const calls = cloudflare.calls.length;
    cloudflare.setCreateStatus(200);
    const { status, result } = await mint(JOB_CLAIMS, '{"script":"bouncer"}');
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'script_not_allowed' });
    expect(cloudflare.calls).toHaveLength(calls);
  });

  it('stores only the named Worker as a scoped window intent, and the full list unscoped', async () => {
    installFakes(github);
    const scoped = issued((await mint(scriptedClaims(), '{"script":"bouncer"}')).result);
    expect(await intendedScriptsOf(scoped.tokenId)).toEqual(['bouncer']);
    // The unscoped mint rides the policy without script tags; both of its Workers are covered.
    const unscoped = issued((await mint(JOB_CLAIMS, '{}')).result);
    expect(await intendedScriptsOf(unscoped.tokenId)).toEqual(['bouncer', 'bouncer-watch']);
  });

  it('keeps the YAML permission-group order in an unscoped mint audit row', async () => {
    installFakes(github);
    expect((await mint(JOB_CLAIMS, '{}')).status).toBe(200);
    const [minted] = await deployTokenEvents('minted');
    expect(minted.data.attributes.permissionGroups).toEqual([
      D1_GROUP,
      CONTAINERS_GROUP,
      ROUTES_GROUP,
    ]);
  });

  it('refuses another workflow, a pull_request job and another GitHub environment, with no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refusals = [
      {
        ...JOB_CLAIMS,
        job_workflow_ref: 'acme/bouncer/.github/workflows/evil.yml@refs/heads/main',
      },
      { ...JOB_CLAIMS, event_name: 'pull_request' },
      {
        ...JOB_CLAIMS,
        environment: 'development',
        sub: 'repo:acme@654/bouncer@321:environment:development',
      },
      { ...JOB_CLAIMS, ref: 'refs/heads/feature' },
    ];
    for (const claims of refusals) {
      const { status, result } = await mint(claims);
      expect(status, JSON.stringify(claims)).toBe(401);
      expect(result).toEqual({ status: 'denied', reason: 'identity_rejected' });
    }
    expect(cloudflare.calls).toEqual([]);
    const denials = (await flushedDenials()).map(event => event.data);
    expect(denials.every(denial => denial.outcomeDetail === 'identity_rejected')).toBe(true);
    expect(denials.map(denial => denial.attributes.provider)).toContain('cloudflare');
  });

  it('denies a GitHub policy without the grant, and audits the reason', async () => {
    const cloudflare = installFakes(github);
    const { status, result } = await mint({
      ...JOB_CLAIMS,
      job_workflow_ref: PLAIN_WORKFLOW,
    });
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'grant_not_allowed' });
    expect(cloudflare.calls).toEqual([]);
    const [denial] = await flushedDenials();
    expect(denial.type).toBe('ai.kilo.sts.deploy_token.denied');
    expect(denial.data.attributes).toMatchObject({
      reason: 'grant_not_allowed',
      workload: 'ci-bouncer-lint',
      channel: 'http',
    });
  });

  it('refuses a token beyond maxActive and beyond the hourly cap, with no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    const first = issued((await mint()).result);
    issued((await mint()).result);
    const third = await mint();
    expect(third.status).toBe(429);
    expect(third.result).toMatchObject({ status: 'limited', reason: 'too_many_active' });
    expect(Number(third.response.headers.get('retry-after'))).toBeGreaterThan(3000);
    expect(cloudflare.creates()).toHaveLength(2);

    // A revoked token frees its slot, but every creation counts against the hour (4 here).
    expect((await revoke(first.tokenId)).status).toBe(200);
    const third2 = issued((await mint()).result);
    expect((await revoke(third2.tokenId)).status).toBe(200);
    const fourth = issued((await mint()).result);
    expect((await revoke(fourth.tokenId)).status).toBe(200);
    const capped = await mint();
    expect(capped.result).toMatchObject({ status: 'limited', reason: 'rate_limited' });
    expect(cloudflare.creates()).toHaveLength(4);
    const reasons = (await flushedDenials()).map(event => event.data.attributes.reason);
    expect(reasons).toEqual(expect.arrayContaining(['too_many_active', 'rate_limited']));
  });

  const planWorkload = 'ci-deploy-bouncer-plan';

  function requestFor(workload: string, runAttempt = '1', grant = shippedGrant(workload)) {
    const identity = policyIndex.get('production', workload)?.identity;
    if (identity?.kind !== 'github-oidc') throw new Error('missing GitHub identity');
    return runInDurableObject(getDeployTokenStub(env, config), async (_instance, state) =>
      mintWithProductionPolicy(state, {
        environment: 'production',
        policyIdentityDigest: await fixtureIdentityDigest(policyIndex, 'production', workload),
        caller: {
          ...CALLER,
          workload,
          run: { jobWorkflowRef: identity.jobWorkflowRefs[0], runId: '500', runAttempt },
        },
        grant,
        requestedAt: Date.now(),
      })
    );
  }

  function shippedCloudflare() {
    const cloudflare = installFakes(github);
    cloudflare.editPolicies(policies => {
      const names = [
        ...CLOUDFLARE_DEPLOY_PINS.allowedGroups,
        CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup,
      ];
      for (const policy of policies) {
        for (const group of policy.permission_groups) {
          group.name = names.find(pin => pin.id === group.id)?.name;
        }
      }
    });
    DeployTokenDO.cloudflareDeployPins = CLOUDFLARE_DEPLOY_PINS;
    DeployTokenDO.policyIndexOverride = null;
    return cloudflare;
  }

  it.each([
    [planWorkload, false],
    [planWorkload, true],
    ['ci-infra-cloud-apply', false],
    ['ci-infra-cloud-drift', false],
    ['ci-infra-cloud-legacy-drift', false],
    ['ci-infra-private-drift', false],
    ['ci-infra-bouncer-apply', false],
    ['ci-infra-bouncer-drift', false],
  ] as const)('excludes %s from change evidence (overlap: %s)', async (workload, overlap) => {
    const cloudflare = shippedCloudflare();
    try {
      const plan = await requestFor(workload);
      if (plan.status !== 'minted') throw new Error('plan failed');
      const deploy = overlap ? await requestFor('ci-deploy-bouncer') : null;
      if (deploy && deploy.status !== 'minted') throw new Error('deploy failed');
      cloudflare.scripts.push({ id: 'unrelated-worker', modified_on: cloudflareIso(Date.now()) });
      advanceClock(18 * 60_000);
      await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
        new DeployTokenDO(state, PRODUCTION_FIXTURE_ENV).alarm()
      );
      const events = await deployTokenEvents('unexpected_script');
      if (deploy) {
        expect(events.map(event => event.data.attributes)).toMatchObject([
          {
            script: 'unrelated-worker',
            tokenIds: [deploy.tokenId],
            workloads: ['ci-deploy-bouncer'],
          },
        ]);
        expect((await windowCheckOf(deploy.tokenId))?.window_check).toBe('checked');
      } else {
        expect(events).toEqual([]);
        expect(cloudflare.scriptLists()).toEqual([]);
      }
      expect(await windowCheckOf(plan.tokenId)).toEqual({
        window_check: 'not_applicable',
        window_check_attempts: 0,
      });
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it.each([false, true])(
    'caps the shipped Bouncer deploy at four creations per attempt (retry: %s)',
    async retry => {
      const cloudflare = shippedCloudflare();
      try {
        if (retry) {
          cloudflare.queueCreateResponse(() => new Response('upstream error', { status: 500 }));
        }
        const workload = 'ci-deploy-bouncer';
        for (let i = 0; i < (retry ? 3 : 4); i++) {
          expect(await requestFor(workload)).toMatchObject({ status: 'minted' });
        }
        expect(await requestFor(workload)).toMatchObject({
          status: 'limited',
          reason: 'run_limit',
        });
        expect(cloudflare.creates()).toHaveLength(4);
      } finally {
        DeployTokenDO.cloudflareDeployPins = TEST_PINS;
        DeployTokenDO.policyIndexOverride = authority.policies;
      }
    }
  );

  it('limits the shipped Bouncer plan to one read token per attempt and refuses a deploy grant', async () => {
    const cloudflare = shippedCloudflare();
    const request = (attempt: string, grant?: CloudflareDeployGrant) =>
      requestFor(planWorkload, attempt, grant);
    try {
      expect(await request('1', shippedGrant('ci-deploy-bouncer'))).toMatchObject({
        status: 'unavailable',
      });
      expect(cloudflare.creates()).toHaveLength(0);
      expect(await request('1')).toMatchObject({ status: 'minted' });
      expect(await request('1')).toMatchObject({ status: 'limited', reason: 'run_limit' });
      expect(cloudflare.creates()).toHaveLength(1);
      // A missed revoke must not block the next scheduled attempt.
      advanceClock(10 * 60_000);
      expect(await request('1')).toMatchObject({ status: 'limited', reason: 'run_limit' });
      expect(await request('2')).toMatchObject({ status: 'minted' });
      expect(cloudflare.creates()).toHaveLength(2);
      for (const create of cloudflare.creates()) {
        expect(create.body).toMatchObject({
          policies: [
            {
              effect: 'allow',
              permission_groups: [{ id: '1b68681d11f443a4979c6d08c3211f13' }],
              resources: {
                [`com.cloudflare.api.account.${ACCOUNT_ID}`]: {
                  'com.cloudflare.edge.worker.script.a542c210332645b7bad8e8424ef5cedb': '*',
                  'com.cloudflare.edge.worker.script.d844de0c3b4b4606bf2bc5ce8f3c381b': '*',
                },
              },
            },
          ],
        });
      }
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('counts maxActive and maxPerHour in run attempts under maxPerRun, and caps each attempt', async () => {
    const cloudflare = installFakes(github);
    // Three parallel jobs of one run each get a token, though maxActive is 1.
    const tokens = [];
    for (let job = 0; job < 3; job += 1)
      tokens.push(issued((await mint(runsClaims('500'))).result));
    const fourth = await mint(runsClaims('500'));
    expect(fourth.status).toBe(429);
    expect(fourth.result).toMatchObject({ status: 'limited', reason: 'run_limit' });
    expect(Number(fourth.response.headers.get('retry-after'))).toBeGreaterThan(3000);

    // Another run waits while the first holds an unexpired token, and gets its own once all are
    // revoked.
    const other = await mint(runsClaims('501'));
    expect(other.result).toMatchObject({ status: 'limited', reason: 'too_many_active' });
    for (const token of tokens) {
      expect((await revoke(token.tokenId, runsClaims('500'))).status).toBe(200);
    }
    const second = issued((await mint(runsClaims('501'))).result);
    expect((await revoke(second.tokenId, runsClaims('501'))).status).toBe(200);

    // Two run attempts made tokens this hour: a third waits, a re-run attempt counts as a new one,
    // and a further job of a counted attempt still gets its token.
    const third = await mint(runsClaims('502'));
    expect(third.result).toMatchObject({ status: 'limited', reason: 'rate_limited' });
    const rerun = await mint(runsClaims('500', '2'));
    expect(rerun.result).toMatchObject({ status: 'limited', reason: 'rate_limited' });
    const sameRun = issued((await mint(runsClaims('501'))).result);
    expect((await revoke(sameRun.tokenId, runsClaims('501'))).status).toBe(200);
    expect(cloudflare.creates()).toHaveLength(5);

    // An hour later the first two attempts left the hour: the re-run attempt gets its token.
    advanceClock(3600_000 + 1000);
    issued((await mint(runsClaims('500', '2'))).result);
    const reasons = (await flushedDenials()).map(event => event.data.attributes.reason);
    expect(reasons).toEqual(
      expect.arrayContaining(['run_limit', 'too_many_active', 'rate_limited'])
    );
  });

  it('does not replay a lost manager assertion response in the original deploy mint', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { namespace, attempts, signedAssertions } = failManagerSigning(
      Object.assign(new Error('signer reply lost'), { retryable: true }),
      { failures: 1, timing: 'after-signing' }
    );
    const result = await runInDurableObject(
      getDeployTokenStub(env, config),
      async (_instance, state) =>
        new DeployTokenDO(state, { ...env, STS_SIGNER_DO: namespace }).mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            CALLER.workload
          ),
          caller: CALLER,
          grant: bouncerGrant(),
          requestedAt: Date.now(),
        })
    );

    // One application attempt: the runtime owns retrying, so the lost reply fails the mint closed.
    expect(result).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(attempts).toHaveLength(1);
    expect(signedAssertions).toHaveLength(1);
    expect(cloudflare.creates()).toHaveLength(0);
    expect(await tokenEvents()).toEqual([]);
  });

  it('gives back a run slot when the signer fails before create', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Two of this run attempt's three tokens are already made: one slot is left.
    issued((await mint(runsClaims('700'))).result);
    issued((await mint(runsClaims('700'))).result);
    expect(cloudflare.creates()).toHaveLength(2);
    const grant = authority.policies.get('development', 'ci-deploy-runs')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no run grant');
    const { namespace, attempts, signedAssertions } = failManagerSigning(
      Object.assign(new Error('signer failed'), { retryable: true, overloaded: true }),
      { failures: 1, timing: 'before-dispatch' }
    );
    // Use a cold client so the existing minting-credential and login caches cannot mask the fault.
    const failed = await runInDurableObject(
      getDeployTokenStub(env, config),
      async (_instance, state) =>
        new DeployTokenDO(state, { ...env, STS_SIGNER_DO: namespace }).mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            'ci-deploy-runs'
          ),
          caller: {
            ...CALLER,
            workload: 'ci-deploy-runs',
            run: { jobWorkflowRef: RUNS_WORKFLOW, runId: '700', runAttempt: '1' },
          },
          grant,
          requestedAt: Date.now(),
        })
    );
    // One application attempt, failed closed: an overloaded object is never retried.
    expect(failed).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(attempts).toHaveLength(1);
    expect(signedAssertions).toHaveLength(0);
    expect(cloudflare.creates()).toHaveLength(2);
    // The reservation was given back: the failed attempt left no row for the run.
    expect(
      await runInDurableObject(
        getDeployTokenStub(env, config),
        (_instance, state) =>
          state.storage.sql
            .exec<{ count: number }>(
              "SELECT count(*) AS count FROM deploy_token WHERE run_id = '700'"
            )
            .toArray()[0]?.count
      )
    ).toBe(2);
    // The next request can use the freed slot to mint the last token exactly once.
    expect((await mint(runsClaims('700'))).result).toMatchObject({ status: 'ok' });
    expect(cloudflare.creates()).toHaveLength(3);
    // The freed slot was not an extra allowance: the run now holds maxPerRun tokens.
    expect((await mint(runsClaims('700'))).result).toMatchObject({
      status: 'limited',
      reason: 'run_limit',
    });
    expect(cloudflare.creates()).toHaveLength(3);
  });

  it('uses a fresh active slot when a later job resumes after revoking its earlier token', async () => {
    installFakes(github);
    // An ordered path: the first job's token is revoked before the next job of the run starts.
    const first = issued((await mint(runsClaims('600'))).result);
    expect((await revoke(first.tokenId, runsClaims('600'))).status).toBe(200);
    issued((await mint(runsClaims('601'))).result);
    expect((await mint(runsClaims('600'))).result).toMatchObject({
      status: 'limited',
      reason: 'too_many_active',
    });
    // A run attempt that made no token this hour still waits.
    expect((await mint(runsClaims('602'))).result).toMatchObject({
      status: 'limited',
      reason: 'too_many_active',
    });
  });

  it('answers unavailable without the minting credential, and makes no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.manager.removeCredential();
    expect((await mint()).result).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.calls).toEqual([]);
  });

  it('mints nothing in an environment without CF_DEPLOY_ACCOUNT_ID', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await runInDurableObject(
      getDeployTokenStub(env, config),
      async (_instance, state) =>
        new DeployTokenDO(state, { ...env, CF_DEPLOY_ACCOUNT_ID: '' }).mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            'ci-deploy-bouncer'
          ),
          caller: {
            workload: 'ci-deploy-bouncer',
            identity: 'github',
            channel: 'http',
            run: { jobWorkflowRef: DEPLOY_WORKFLOW, runId: '1' },
          },
          grant: {
            grant: 'cloudflare-deploy',
            permissionSet: 'x',
            permissionGroups: [
              { id: SCRIPTS_GROUP, name: 'Workers Scripts Write', scope: 'account' },
            ],
            zones: [],
            intendedScripts: ['bouncer'],
            intendedRoutes: [],
            ttlSeconds: 3600,
            maxActive: 1,
            maxPerHour: 1,
          },
          requestedAt: Date.now(),
        })
    );
    expect(result).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.calls).toEqual([]);
  });

  it.each<[string, CloudflareDeployPins]>([
    ['the forbidden-id pin is empty', { ...TEST_PINS, forbiddenGroupIds: [] }],
    ['the allowed-group pin is empty', { ...TEST_PINS, allowedGroups: [] }],
    ['the reserved-script-tag pin is empty', { ...TEST_PINS, reservedScriptTags: {} }],
  ])('refuses every mint while CF_DEPLOY_ACCOUNT_ID is set and %s', async (_name, pins) => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    DeployTokenDO.cloudflareDeployPins = pins;
    try {
      const { status, result, response } = await mint();
      expect(status).toBe(403);
      expect(result).toEqual({ status: 'denied', reason: 'not_configured' });
      expect(response.headers.get('retry-after')).toBeNull();
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
    }
    expect(cloudflare.calls).toEqual([]);
    expect(cloudflare.manager.reads).toEqual([]);
    const [denial] = await flushedDenials();
    expect(denial.data.attributes).toMatchObject({
      reason: 'not_configured',
      workload: 'ci-deploy-bouncer',
    });
  });

  it('makes no token for a request that reached the object after its budget', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const policy = authority.policies.get('development', 'ci-deploy-bouncer');
    const grant = policy?.dynamic[0];
    if (grant === undefined || grant.grant !== 'cloudflare-deploy') throw new Error('no grant');
    const result = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        'ci-deploy-bouncer'
      ),
      caller: {
        workload: 'ci-deploy-bouncer',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: DEPLOY_WORKFLOW, runId: '1' },
      },
      grant,
      requestedAt: Date.now() - DEPLOY_TOKEN_MINT_BUDGET_MS - 1000,
    });
    expect(result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.calls).toEqual([]);
  });

  it('deletes a token Cloudflare made with a group it was not asked for, or one that administers tokens', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.addGroup({ id: '9'.repeat(32), name: 'Account API Tokens Write' });
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(0);
    const events = await tokenEvents();
    expect(events.map(event => [event.type, event.data.attributes.cause])).toEqual([
      ['ai.kilo.sts.deploy_token.revoked', 'grant_mismatch'],
    ]);
    expect(events[0].data.attributes.result).toBe('deleted');
  });

  it('deletes a token whose expiry is not the one asked for', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setExpirySkewMs(24 * 60 * 60 * 1000);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect((await tokenEvents()).map(event => event.data.attributes.cause)).toEqual([
      'expiry_mismatch',
    ]);
  });

  it('deletes a token whose expiry is later than asked for, even inside the tolerance', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setExpirySkewMs(60_000);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.tokens.size).toBe(0);
    expect((await tokenEvents()).map(event => event.data.attributes.cause)).toEqual([
      'expiry_mismatch',
    ]);
  });

  it('deletes at once a token whose create answer names it but leaves out its expiry', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setOmitExpiry(true);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(0);
    expect((await tokenEvents()).map(event => [event.type, event.data.attributes.cause])).toEqual([
      ['ai.kilo.sts.deploy_token.revoked', 'grant_mismatch'],
    ]);
  });

  it('refuses a mint while the environment holds its share of the account tokens, with no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Owed deletions of other workloads count: each token still holds a place at Cloudflare.
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const now = Date.now();
      for (let index = 0; index < DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING; index += 1) {
        state.storage.sql.exec(
          `INSERT INTO deploy_token (token_id, workload, caller, run_id, permission_set, state, created_at, expires_at, delete_cause, delete_retry_at, intended_scripts, intended_routes, zones) VALUES ('${index.toString(16).padStart(32, '9')}', 'ci-deploy-other', '${JSON.stringify({ ...CALLER, workload: 'ci-deploy-other' })}', '1', 'bouncer-deploy', 'failed', ${now - 7200_000}, ${now - 3600_000}, 'expired', ${now + 3600_000}, '[]', '[]', '[]')`
        );
      }
    });
    const { status, result } = await mint();
    expect(status).toBe(429);
    expect(result).toEqual({
      status: 'limited',
      reason: 'account_limit',
      retryAfterSeconds: DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.creates()).toEqual([]);
    // One deletion confirmed: a place frees up.
    await sqlInObject(
      `UPDATE deploy_token SET state = 'deleted', delete_cause = NULL WHERE token_id = '${'0'.padStart(32, '9')}'`
    );
    issued((await mint()).result);
  });

  it('counts a failed creation against the account share only while its outcome is unknown, and a token the sweep could not delete', async () => {
    installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Creations Cloudflare refused, or that never reached it, made no token.
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const now = Date.now();
      for (let index = 0; index < DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING; index += 1) {
        state.storage.sql.exec(
          `INSERT INTO deploy_token (workload, caller, run_id, permission_set, state, created_at, expires_at, ended_at, intended_scripts, intended_routes, zones) VALUES ('ci-deploy-other', '${JSON.stringify({ ...CALLER, workload: 'ci-deploy-other' })}', '1', 'bouncer-deploy', 'failed', ${now - 60_000}, ${now - 30_000}, ${now - 30_000}, '[]', '[]', '[]')`
        );
      }
    });
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    // All but one lost their answer, so a token may exist for each; with one the sweep could not
    // delete, the environment holds its share.
    await sqlInObject(
      'UPDATE deploy_token SET outcome_unknown = 1 WHERE token_id IS NULL AND slot > (SELECT min(slot) FROM deploy_token)'
    );
    await sqlInObject(
      `INSERT INTO deploy_token_sweep_retry (token_id, token_name, expires_at, retry_at) VALUES ('${'1'.repeat(32)}', 'sts-development-ci-deploy-bouncer-1-9', 0, ${Date.now() + 3600_000})`
    );
    expect((await mint()).result).toMatchObject({ status: 'limited', reason: 'account_limit' });
    await sqlInObject('DELETE FROM deploy_token_sweep_retry');
    issued((await mint()).result);
  });

  it.each<[string, (policies: FakePolicy[]) => void]>([
    [
      'leaves out a group name',
      policies => {
        delete policies[0].permission_groups[0].name;
      },
    ],
    [
      'names a group otherwise than the policy declares its id',
      policies => {
        policies[0].permission_groups[0].name = 'Workers KV Storage Write';
      },
    ],
    [
      // A policy listing the id of a token-administering group under a harmless name.
      'names a declared id as a token-administering group',
      policies => {
        policies[0].permission_groups[0].name = 'Account API Tokens Write';
      },
    ],
    [
      'returns another account',
      policies => {
        policies[0].resources = { [`com.cloudflare.api.account.${'9'.repeat(32)}`]: '*' };
      },
    ],
    [
      'returns another zone',
      policies => {
        policies[1].resources = { [`com.cloudflare.api.account.zone.${'8'.repeat(32)}`]: '*' };
      },
    ],
    [
      'returns a deny policy',
      policies => {
        policies[0].effect = 'deny';
      },
    ],
    [
      'moves a group onto the zone policy',
      policies => {
        const [moved] = policies[0].permission_groups.splice(1, 1);
        policies[1].permission_groups.push(moved);
      },
    ],
  ])('deletes a token whose returned grant %s', async (_name, edit) => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.editPolicies(edit);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(0);
    expect((await tokenEvents()).map(event => [event.type, event.data.attributes.cause])).toEqual([
      ['ai.kilo.sts.deploy_token.revoked', 'grant_mismatch'],
    ]);
  });

  it.each<[string, CloudflareDeployPins]>([
    ['a pinned forbidden group', { ...TEST_PINS, forbiddenGroupIds: [CONTAINERS_GROUP] }],
    [
      'a permission group outside the allowed ones',
      { ...TEST_PINS, allowedGroups: TEST_PINS.allowedGroups.slice(1) },
    ],
    [
      'an allowed group under another scope',
      {
        ...TEST_PINS,
        allowedGroups: TEST_PINS.allowedGroups.map(group => ({ ...group, scope: 'zone' as const })),
      },
    ],
    [
      'an allowed group under another name',
      {
        ...TEST_PINS,
        allowedGroups: TEST_PINS.allowedGroups.map(group =>
          group.id === D1_GROUP ? { ...group, name: 'Workers Routes Write' } : group
        ),
      },
    ],
    [
      'a zone outside its environment',
      { ...TEST_PINS, allowedZones: { ...TEST_PINS.allowedZones, development: MORE_ZONES } },
    ],
  ])('refuses to mint a grant that lists %s, with no Cloudflare call', async (_name, pins) => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    class PinnedDeployTokenDO extends DeployTokenDO {
      static override cloudflareDeployPins = pins;
    }
    const result = await runInDurableObject(
      getDeployTokenStub(env, config),
      async (_instance, state) =>
        await new PinnedDeployTokenDO(state, env).mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            CALLER.workload
          ),
          caller: CALLER,
          grant: bouncerGrant(),
          requestedAt: Date.now(),
        })
    );
    expect(result).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.calls).toEqual([]);
  });

  it('advertises when a slot opens under an hourly cap lowered below the creations in the hour', async () => {
    installFakes(github);
    const now = Date.now();
    for (const minutesAgo of [50, 40, 30, 20]) {
      const createdAt = now - minutesAgo * 60_000;
      await sqlInObject(
        `INSERT INTO deploy_token (workload, caller, run_id, permission_set, state, created_at, expires_at, ended_at, intended_scripts, intended_routes, zones) VALUES ('ci-deploy-bouncer', '${JSON.stringify(CALLER)}', '1', 'bouncer-deploy', 'failed', ${createdAt}, ${createdAt + 30_000}, ${createdAt + 30_000}, '[]', '[]', '[]')`
      );
    }
    const capped = { ...bouncerGrant(), maxActive: 1, maxPerHour: 2 };
    DeployTokenDO.policyIndexOverride = grantIndex(capped);
    const result = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        CALLER.workload
      ),
      caller: CALLER,
      grant: capped,
      requestedAt: Date.now(),
    });
    DeployTokenDO.policyIndexOverride = authority.policies;
    // Two of the four must leave the hour: the one made 30 minutes ago is the second to leave.
    if (result.status !== 'limited') throw new Error(`expected a refusal, got ${result.status}`);
    expect(result.reason).toBe('rate_limited');
    expect(result.retryAfterSeconds).toBeGreaterThan(29 * 60);
    expect(result.retryAfterSeconds).toBeLessThanOrEqual(30 * 60);
  });

  it('drops a credential Cloudflare refused with 401, holds the alarm, audits the refusal, and reads the manager again on the next mint', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setCreateStatus(401);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    const [failed] = await tokenEvents();
    expect(failed.type).toBe('ai.kilo.sts.deploy_token.mint_failed');
    expect(failed.data.outcomeDetail).toBe('refused');
    expect(failed.data.attributes).toMatchObject({
      workload: 'ci-deploy-bouncer',
      outcome: 'refused',
      httpStatus: 401,
      runId: '9001',
    });
    expect(failed.data.attributes.tokenName).toMatch(
      /^sts-development-ci-deploy-bouncer-9001-\d+$/
    );
    expect((await credentialHold())?.hold_ms).toBe(DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS);
    cloudflare.setCreateStatus(200);
    issued((await mint()).result);
    expect(cloudflare.manager.reads).toHaveLength(2);
    // Cloudflare took the credential again: the hold ended.
    expect(await credentialHold()).toBeUndefined();
  });

  it('keeps the credential and starts no hold after a 403 on token creation', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setCreateStatus(403);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect((await deployTokenEvents('mint_failed'))[0].data.attributes.httpStatus).toBe(403);
    expect(await credentialHold()).toBeUndefined();
    cloudflare.setCreateStatus(200);
    issued((await mint()).result);
    expect(cloudflare.manager.reads).toHaveLength(1);
  });

  it('waits out a 429 from Cloudflare without another call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setCreateStatus(429);
    expect((await mint()).result).toEqual({ status: 'unavailable', retryAfterSeconds: 90 });
    cloudflare.setCreateStatus(200);
    const held = await mint();
    expect(held.result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.creates()).toHaveLength(1);
  });

  it('audits a creation whose outcome is unknown, retries a 5xx once, and brings the sweep forward', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setCreateStatus(502);
    const before = Date.now();
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.creates()).toHaveLength(2);
    const next = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
        .one()
    );
    expect(next.next_sweep_at).toBeLessThan(before + 2 * 3600_000);
    const events = await tokenEvents();
    expect(events.map(event => [event.type, event.data.attributes.outcome])).toEqual([
      ['ai.kilo.sts.deploy_token.mint_failed', 'unknown'],
      ['ai.kilo.sts.deploy_token.mint_failed', 'unknown'],
    ]);
    expect(events[0].data.attributes.slot).toEqual(expect.any(Number));
    expect(events[1].data.attributes.slot).not.toBe(events[0].data.attributes.slot);
    const rows = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ outcome_unknown: number }>('SELECT outcome_unknown FROM deploy_token ORDER BY slot')
        .toArray()
    );
    // Both failed attempts count against the account share until such tokens would have been swept.
    expect(rows.map(row => row.outcome_unknown)).toEqual([1, 1]);
    expect(events[0].data.attributes).not.toHaveProperty('httpStatus');
    expect(JSON.stringify(events)).not.toContain('cfat_');
  });

  it('retries a transient Cloudflare 500 in a fresh slot while preserving the first slot for sweep and audit', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.queueCreateResponse(() => new Response('upstream error', { status: 500 }));
    const before = Date.now();
    const minted = await mint();
    expect(minted.status).toBe(200);
    const token = issued(minted.result);
    expect(cloudflare.creates()).toHaveLength(2);

    const next = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
        .one()
    );
    expect(next.next_sweep_at).toBeLessThan(before + 2 * 3600_000);

    const rows = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ slot: number; state: string; outcome_unknown: number; token_id: string | null }>(
          'SELECT slot, state, outcome_unknown, token_id FROM deploy_token ORDER BY slot'
        )
        .toArray()
    );
    expect(rows).toEqual([
      { slot: expect.any(Number), state: 'failed', outcome_unknown: 1, token_id: null },
      { slot: expect.any(Number), state: 'active', outcome_unknown: 0, token_id: token.tokenId },
    ]);
    expect(rows[1].slot).not.toBe(rows[0].slot);

    const events = await tokenEvents();
    expect(events.map(event => [event.type, event.data.attributes.outcome ?? null])).toEqual([
      ['ai.kilo.sts.deploy_token.mint_failed', 'unknown'],
      ['ai.kilo.sts.deploy_token.minted', null],
    ]);
  });

  it('does not retry a non-5xx unknown creation outcome such as an unreadable 200 body', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.queueCreateResponse(() => Response.json({ success: true, result: {} }));
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.creates()).toHaveLength(1);
  });

  it('retries a transient Cloudflare create timeout in a fresh slot while preserving the first slot for sweep and audit', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.queueCreateResponse(() => {
      throw new DOMException('request timed out', 'TimeoutError');
    });
    const before = Date.now();
    const minted = await mint();
    expect(minted.status).toBe(200);
    const token = issued(minted.result);
    expect(cloudflare.creates()).toHaveLength(2);

    const next = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
        .one()
    );
    expect(next.next_sweep_at).toBeLessThan(before + 2 * 3600_000);

    const rows = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ slot: number; state: string; outcome_unknown: number; token_id: string | null }>(
          'SELECT slot, state, outcome_unknown, token_id FROM deploy_token ORDER BY slot'
        )
        .toArray()
    );
    expect(rows).toEqual([
      { slot: expect.any(Number), state: 'failed', outcome_unknown: 1, token_id: null },
      { slot: expect.any(Number), state: 'active', outcome_unknown: 0, token_id: token.tokenId },
    ]);
    expect(rows[1].slot).not.toBe(rows[0].slot);

    const events = await tokenEvents();
    expect(events.map(event => [event.type, event.data.attributes.outcome ?? null])).toEqual([
      ['ai.kilo.sts.deploy_token.mint_failed', 'unknown'],
      ['ai.kilo.sts.deploy_token.minted', null],
    ]);
  });

  it('retries a Cloudflare create transport error at most once and fails closed when the retry also fails', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.queueCreateResponse(() => {
      throw new TypeError('network reset');
    });
    cloudflare.queueCreateResponse(() => {
      throw new DOMException('request timed out', 'TimeoutError');
    });
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.creates()).toHaveLength(2);

    const rows = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ outcome_unknown: number }>('SELECT outcome_unknown FROM deploy_token ORDER BY slot')
        .toArray()
    );
    expect(rows.map(row => row.outcome_unknown)).toEqual([1, 1]);
  });

  it('does not exceed workload rate limits when retrying a Cloudflare 5xx and preserves its Retry-After', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // ci-deploy-bouncer allows maxActive: 2 and maxPerHour: 4. Spend 3 slots cleanly first.
    for (let i = 0; i < 3; i += 1) {
      const ok = issued((await mint()).result);
      expect((await revoke(ok.tokenId)).status).toBe(200);
    }
    // The 4th slot hits a Cloudflare 503 with Retry-After: 1 (within budget): no 5th slot may be
    // allocated inside the hour, and the caller keeps the 1-second hint from attempt 1.
    cloudflare.queueCreateResponse(
      () => new Response('upstream error', { status: 503, headers: { 'retry-after': '1' } })
    );
    const fourth = await mint();
    expect(fourth.status).toBe(503);
    expect(fourth.result).toMatchObject({ status: 'unavailable', retryAfterSeconds: 1 });
    expect(cloudflare.creates()).toHaveLength(4);
  });

  it('does not retry a Cloudflare 503 when Retry-After exceeds remaining mint budget, holds subsequent mints, and still allows revoke', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const existing = issued((await mint()).result);
    cloudflare.queueCreateResponse(
      () => new Response('overloaded', { status: 503, headers: { 'retry-after': '45' } })
    );
    const res = await mint();
    expect(res.status).toBe(503);
    expect(res.result).toMatchObject({ status: 'unavailable', retryAfterSeconds: 45 });
    expect(cloudflare.creates()).toHaveLength(2);
    // Subsequent mints honour the create-only 503 hold without calling POST /tokens again.
    const held = await mint();
    expect(held.status).toBe(503);
    expect(held.result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.creates()).toHaveLength(2);
    // Revocation of already-issued tokens is never blocked by a create-only 503 hold.
    expect(await revoke(existing.tokenId)).toEqual({
      status: 200,
      body: { status: 'revoked', tokenId: existing.tokenId },
    });
    expect(cloudflare.deletes()).toHaveLength(1);
  });
});

describe('revoke', () => {
  it('lets the owner job revoke, and refuses another workload and another run', async () => {
    const cloudflare = installFakes(github);
    const token = issued((await mint()).result);

    const crossed = await revoke(token.tokenId, OTHER_CLAIMS);
    expect(crossed).toEqual({ status: 404, body: { status: 'not_found' } });
    const otherRun = await revoke(token.tokenId, { ...JOB_CLAIMS, run_id: '9002' });
    expect(otherRun.status).toBe(404);
    const unknown = await revoke('1'.repeat(32));
    expect(unknown.status).toBe(404);
    expect(cloudflare.deletes()).toEqual([]);

    // A re-run attempt of the same run may revoke it.
    const own = await revoke(token.tokenId, { ...JOB_CLAIMS, run_attempt: '2' });
    expect(own).toEqual({ status: 200, body: { status: 'revoked', tokenId: token.tokenId } });
    expect(cloudflare.deletes().map(call => call.path)).toEqual([
      `/accounts/${ACCOUNT_ID}/tokens/${token.tokenId}`,
    ]);
    expect(cloudflare.deletes()[0].authorization).toBe(`Bearer ${MINTING_CREDENTIAL}`);
    // Already deleted: no second Cloudflare call.
    expect((await revoke(token.tokenId)).status).toBe(200);
    expect(cloudflare.deletes()).toHaveLength(1);

    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes)).toEqual([
      expect.objectContaining({ cause: 'caller', result: 'deleted', runId: '9001' }),
    ]);
    const denials = (await flushedDenials()).map(event => [
      event.data.attributes.workload,
      event.data.attributes.reason,
      event.data.attributes.tokenId,
    ]);
    // Revoke probes count as per-actor overflow: the caller-chosen token id never
    // reaches the row, but the probing workload and reason still do.
    expect(denials).toEqual(
      expect.arrayContaining([
        ['ci-deploy-other', 'not_owner', undefined],
        ['ci-deploy-bouncer', 'other_run', undefined],
        ['ci-deploy-bouncer', 'unknown_token', undefined],
      ])
    );
  });

  it('does not replay a lost revoke reply and leaves the one deletion in place', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const cloudflare = installFakes(github);
    const token = issued((await mint()).result);
    let loseFirstReply = true;
    const getByName = vi.fn((name: string) => {
      const stub = env.STS_DEPLOY_TOKEN_DO.getByName(name);
      if (!loseFirstReply) return stub;
      loseFirstReply = false;
      return new Proxy(stub, {
        get(target, property) {
          if (property !== 'revoke') return Reflect.get(target, property);
          return async (input: DeployTokenRevokeRequest) => {
            const result: DeployTokenRevokeOutcome & Partial<Disposable> =
              await target.revoke(input);
            result[Symbol.dispose]?.();
            throw Object.assign(new Error('reply lost after commit'), { retryable: true });
          };
        },
      });
    });
    const namespace = new Proxy(env.STS_DEPLOY_TOKEN_DO, {
      get(target, property) {
        return property === 'getByName' ? getByName : Reflect.get(target, property);
      },
    });
    const sendRevoke = async () => {
      const response = await post(
        '/v1/ci/cloudflare-deploy-token/revoke',
        JSON.stringify({ tokenId: token.tokenId }),
        await signToken(github, JOB_CLAIMS),
        { ...env, STS_DEPLOY_TOKEN_DO: namespace }
      );
      return { status: response.status, body: await response.json() };
    };

    // One application attempt: the ambiguous failure is reported, never replayed.
    expect(await sendRevoke()).toEqual({
      status: 503,
      body: { status: 'unavailable', retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS },
    });
    expect(getByName.mock.calls.map(([name]) => name)).toEqual([config.environment]);
    expect(cloudflare.deletes()).toHaveLength(1);

    // The caller's own next revoke finds the token already gone: no second deletion or event.
    expect(await sendRevoke()).toEqual({
      status: 200,
      body: { status: 'revoked', tokenId: token.tokenId },
    });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(
      (await tokenEvents()).filter(event => event.type === 'ai.kilo.sts.deploy_token.revoked')
    ).toHaveLength(1);
  });

  it('audits a failed revoke once, retries it from the alarm, and audits the success', async () => {
    const cloudflare = installFakes(github);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    cloudflare.setDeleteStatus(503);
    expect((await revoke(token.tokenId)).body).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    // Before its retry time a second revoke makes no Cloudflare call and says how long to wait.
    const again = await revoke(token.tokenId);
    expect(again.status).toBe(503);
    expect(again.body).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.deletes()).toHaveLength(1);
    const failures = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(failures.map(event => [event.data.outcome, event.data.attributes.result])).toEqual([
      ['failure', 'delete_failed'],
    ]);

    cloudflare.setDeleteStatus(200);
    await sqlInObject('UPDATE deploy_token SET delete_retry_at = 0');
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.size).toBe(0);
    const results = (await tokenEvents())
      .filter(event => event.type === 'ai.kilo.sts.deploy_token.revoked')
      .map(event => event.data.attributes.result);
    expect(results).toEqual(['delete_failed', 'deleted']);
    expect(consoleText([errors])).not.toContain(MINTING_CREDENTIAL);
  });

  it('joins a deletion of the token the alarm has in flight and answers revoked', async () => {
    const cloudflare = installFakes(github);
    const token = issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    const release = cloudflare.holdDeletes();
    const alarm = alarmNow();
    await vi.waitFor(() => {
      expect(cloudflare.deletes()).toHaveLength(1);
    });
    // The alarm's attempt set the row's retry time before its call; the revoke waits for it.
    const revoking = revoke(token.tokenId);
    await scheduler.wait(200);
    release();
    await alarm;
    expect(await revoking).toEqual({
      status: 200,
      body: { status: 'revoked', tokenId: token.tokenId },
    });
    expect(cloudflare.deletes()).toHaveLength(1);
  });
});
