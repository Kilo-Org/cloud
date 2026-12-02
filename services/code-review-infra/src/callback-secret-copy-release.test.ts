import { describe, expect, it, vi } from 'vitest';
import {
  readBackCallbackSecretCopy,
  releaseCallbackSecretCopy,
} from './callback-secret-copy-release';

const now = Date.parse('2026-11-29T10:00:00Z');
const versionId = '11111111-1111-4111-8111-111111111111';
const differentVersion = '22222222-2222-4222-8222-222222222222';
const challenge = '33333333-3333-4333-8333-333333333333';
const identityId = '44444444-4444-4444-8444-444444444444';
const tokenId = '55555555-5555-4555-8555-555555555555';
const previousVersion = '66666666-6666-4666-8666-666666666666';
const previousDeployment = '77777777-7777-4777-8777-777777777777';
const enabledDeployment = '88888888-8888-4888-8888-888888888888';
const readerIdentityId = '99999999-9999-4999-8999-999999999999';
const readerTokenId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const project = '8cf601df-1c5a-4c8f-9e21-7e9af6728b06';
const folder = '/workloads/kilo-code-review-worker';
const source = 'CALLBACK_TOKEN_SECRET';
const target = `${folder}/${source}`;
const script = 'kilo-code-review-worker';
const bucket = 'kilo-code-review-callback-copy-control';
const account = 'e115e769bcdd4c3d66af59d3332cb394';
const workflow = 'Kilo-Org/cloud/.github/workflows/code-review-callback-copy.yml@refs/heads/main';
const scriptUrl = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${script}`;
const deploymentUrl = `${scriptUrl}/deployments`;
const targetUrl = `https://eu.infisical.com/api/v4/secrets/${source}`;
const projectUrl = `https://eu.infisical.com/api/v1/projects/${project}`;
const armUrl = `https://${account}.r2.cloudflarestorage.com/${bucket}/arm`;
const issuer = 'https://token.actions.githubusercontent.com';
const environment = 'runtime-copy-kilo-code-review-worker';
const etag = 'synthetic-script-etag';
const commit = 'a'.repeat(40);
const run = '12345:1';

function readback() {
  return {
    versionId,
    scriptEtag: etag,
    challenge,
    readAt: now - 5000,
    exclusiveUntil: now + 15 * 60_000,
    approval: {
      repository: 'Kilo-Org/cloud',
      ref: 'refs/heads/main',
      environment,
      commit,
      run,
      dispatcherId: '4062236',
      reviewerId: '1234567',
    },
    inheritance: {
      reviewerId: '1234567',
      verifiedAt: now - 5000,
      previousDeploymentId: previousDeployment,
      enabledDeploymentId: enabledDeployment,
      upload: {
        method: 'POST',
        path: `/accounts/${account}/workers/workers/${script}/versions`,
        resultVersionId: versionId,
        binding: { type: 'inherit', name: source, version_id: previousVersion },
      },
    },
    target: {
      path: target,
      project,
      environment: 'production',
      readersVerified: true,
      noApplicableImportSyncOrApprovalPolicy: true,
    },
    writer: {
      identityId,
      tokenId,
      expiresAt: now + 20 * 60_000,
      authMethods: ['oidc-auth'],
      activeTokenIds: [tokenId],
      permissions: [
        { action: 'create', environment: 'production', secretPath: folder, secretName: source },
      ],
      auth: { accessTokenTTL: 2700, accessTokenMaxTTL: 2700, accessTokenNumUsesLimit: 2 },
      oidc: {
        issuer,
        discoveryUrl: issuer,
        subject:
          'repo:Kilo-Org@201822503/cloud@1145038391:environment:runtime-copy-kilo-code-review-worker',
        audiences: ['urn:kilo:cloud:code-review-callback-copy'],
        claims: {
          repository: 'Kilo-Org/cloud',
          repository_id: '1145038391',
          repository_owner_id: '201822503',
          ref: 'refs/heads/main',
          ref_type: 'branch',
          workflow_ref: workflow,
          event_name: 'workflow_dispatch',
          runner_environment: 'github-hosted',
          actor_id: '4062236',
          environment,
          workflow_sha: commit,
          run_id: '12345',
          run_attempt: '1',
        },
      },
    },
  };
}

function credentials() {
  const put = new URL(armUrl);
  put.search = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': 'synthetic-release-capability',
    'X-Amz-Date': '20261129T100000Z',
    'X-Amz-Expires': '120',
    'X-Amz-Signature': 'a'.repeat(64),
    'X-Amz-SignedHeaders': 'host;if-none-match',
  }).toString();
  return {
    cloudflareMetadata: 'synthetic-cf-metadata',
    infisicalDescribe: `header.${btoa(
      JSON.stringify({
        authTokenType: 'identityAccessToken',
        identityId: readerIdentityId,
        identityAccessTokenId: readerTokenId,
      })
    ).replace(/=+$/, '')}.signature`,
    armPutUrl: put.toString(),
  };
}

const targetMetadata = {
  secretKey: source,
  secretPath: folder,
  workspace: project,
  environment: 'production',
  type: 'shared',
  version: 1,
  secretComment: `code-review-callback-copy:${run}:${versionId}:${challenge}`,
  secretValueHidden: true,
  secretValue: '<hidden-by-infisical>',
};

const absentTarget = {
  reqId: 'synthetic-request',
  statusCode: 404,
  error: 'NotFound',
  message: `Secret with name '${source}' not found`,
};

function fixture(
  options: {
    putStatus?: number;
    armResponse?: Response;
    losePutResponse?: boolean;
    servingVersion?: string;
    versionBindings?: 'source_drift' | 'control_drift';
    previousBindingType?: string;
    precedingVersion?: string;
    projectVersion?: number;
    targetRecord?: object;
    targetError?: { status: number; body: object };
    afterPreflight?: number;
  } = {}
) {
  let clock = now;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url =
      input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
    if (url.href === `${scriptUrl}/versions/${versionId}`) {
      return Response.json({
        success: true,
        result: {
          id: versionId,
          resources: {
            script: { etag, handlers: ['fetch', 'scheduled'] },
            bindings: [
              { name: 'CF_VERSION_METADATA', type: 'version_metadata' },
              {
                name: source,
                type:
                  options.versionBindings === 'source_drift'
                    ? 'secrets_store_secret'
                    : 'secret_text',
              },
              { name: 'CALLBACK_COPY_WRITER', type: 'secret_text' },
              { name: 'ENVIRONMENT', type: 'plain_text', text: 'production' },
              { name: 'SECRETS_SOURCE', type: 'plain_text', text: 'secrets-store' },
              { name: 'CALLBACK_COPY_RUN', type: 'plain_text', text: run },
              { name: 'CALLBACK_COPY_CHALLENGE', type: 'plain_text', text: challenge },
              {
                name: 'CALLBACK_COPY_CONTROL',
                type: 'r2_bucket',
                bucket_name: options.versionBindings === 'control_drift' ? 'other-bucket' : bucket,
              },
            ],
          },
        },
      });
    }
    if (url.href === `${scriptUrl}/versions/${previousVersion}`) {
      return Response.json({
        success: true,
        result: {
          id: previousVersion,
          resources: {
            script: { etag: 'old-etag', handlers: ['fetch'] },
            bindings: [
              { name: source, type: options.previousBindingType ?? 'secret_text' },
              { name: 'ENVIRONMENT', type: 'plain_text', text: 'production' },
              { name: 'SECRETS_SOURCE', type: 'plain_text', text: 'secrets-store' },
            ],
          },
        },
      });
    }
    if (url.href === `${scriptUrl}/schedules`) {
      return Response.json({ success: true, result: { schedules: [{ cron: '* * * * *' }] } });
    }
    if (url.href === `${deploymentUrl}?per_page=1` || url.href === `${deploymentUrl}?per_page=2`) {
      clock = options.afterPreflight ?? now;
      return Response.json({
        success: true,
        result: {
          deployments: [
            {
              id: enabledDeployment,
              created_on: '2026-11-29T09:55:00Z',
              versions: [{ version_id: options.servingVersion ?? versionId, percentage: 100 }],
            },
            ...(url.searchParams.get('per_page') === '2'
              ? [
                  {
                    id: previousDeployment,
                    created_on: '2026-11-29T09:05:00Z',
                    versions: [
                      { version_id: options.precedingVersion ?? previousVersion, percentage: 100 },
                    ],
                  },
                ]
              : []),
          ],
        },
      });
    }
    if (url.href === projectUrl) {
      expect(new Headers(init?.headers).get('authorization')).toBe(
        `Bearer ${credentials().infisicalDescribe}`
      );
      return Response.json({ project: { id: project, version: options.projectVersion ?? 3 } });
    }
    if (`${url.origin}${url.pathname}` === targetUrl) {
      expect(new Headers(init?.headers).get('authorization')).toBe(
        `Bearer ${credentials().infisicalDescribe}`
      );
      expect(Object.fromEntries(url.searchParams)).toEqual({
        projectId: project,
        environment: 'production',
        secretPath: folder,
        type: 'shared',
        viewSecretValue: 'false',
        includeImports: 'false',
        expandSecretReferences: 'false',
      });
      if (options.targetRecord) return Response.json({ secret: options.targetRecord });
      const { status, body } = options.targetError ?? { status: 404, body: absentTarget };
      return Response.json(body, { status });
    }
    if (`${url.origin}${url.pathname}` === armUrl && init?.method === 'PUT') {
      if (options.losePutResponse) throw new Error('synthetic transport failure');
      return options.armResponse ?? new Response(null, { status: options.putStatus ?? 200 });
    }
    throw new Error('unexpected endpoint');
  });
  return { fetch, now: () => clock };
}

describe('independent callback copy release', () => {
  it('releases only an exact scope through a conditional one-key PUT', async () => {
    const io = fixture();
    await expect(releaseCallbackSecretCopy(readback(), credentials(), io)).resolves.toEqual({
      outcome: 'released',
      reason: 'arm_created',
      versionId,
      source,
      target,
    });
    const puts = io.fetch.mock.calls.filter(([, request]) => request?.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(puts[0][1]).toMatchObject({
      headers: { 'if-none-match': '*' },
      redirect: 'manual',
      body: JSON.stringify({
        schema: 'code-review-callback-copy/1',
        source,
        target,
        versionId,
        run,
        challenge,
        releasedAt: now,
        expiresAt: now + 120_000,
        writerIdentityId: identityId,
        writerTokenId: tokenId,
        writerExpiresAt: readback().writer.expiresAt,
      }),
    });
  });

  it.each([
    'writer_policy',
    'writer_run',
    'writer_auth',
    'extra_writer_token',
    'missing_inheritance',
    'stale_inheritance',
    'wrong_inheritance_reviewer',
    'same_inherited_version',
    'inherit_latest',
    'wrong_inheritance_result',
    'self_approval',
    'wrong_target',
    'wrong_key',
    'unsigned_condition',
  ])('refuses %s before any network call', async defect => {
    const review = readback();
    const tokens = credentials();
    if (defect === 'writer_policy')
      review.writer.permissions.push({ ...review.writer.permissions[0], action: 'edit' });
    if (defect === 'writer_run') review.writer.oidc.claims.run_id = '9876';
    if (defect === 'writer_auth') review.writer.authMethods.push('universal-auth');
    if (defect === 'extra_writer_token') review.writer.activeTokenIds.push(differentVersion);
    if (defect === 'self_approval') review.approval.reviewerId = review.approval.dispatcherId;
    if (defect === 'missing_inheritance') Reflect.deleteProperty(review, 'inheritance');
    if (defect === 'stale_inheritance') review.inheritance.verifiedAt = now - 61_000;
    if (defect === 'wrong_inheritance_reviewer') review.inheritance.reviewerId = '9876543';
    if (defect === 'same_inherited_version')
      review.inheritance.upload.binding.version_id = versionId;
    if (defect === 'inherit_latest') review.inheritance.upload.binding.version_id = 'latest';
    if (defect === 'wrong_inheritance_result')
      review.inheritance.upload.resultVersionId = differentVersion;
    if (defect === 'wrong_target') review.target.path = `/shared/${source}`;
    if (defect === 'wrong_key') tokens.armPutUrl = tokens.armPutUrl.replace('/arm?', '/claim?');
    if (defect === 'unsigned_condition')
      tokens.armPutUrl = tokens.armPutUrl.replace('host%3Bif-none-match', 'host');
    const io = fixture();
    await expect(releaseCallbackSecretCopy(review, tokens, io)).resolves.toMatchObject({
      outcome: 'refused',
    });
    expect(io.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [{ servingVersion: differentVersion }, 'inheritance_unproved'],
    [{ versionBindings: 'source_drift' as const }, 'serving_version_unproved'],
    [{ versionBindings: 'control_drift' as const }, 'serving_version_unproved'],
    [{ previousBindingType: 'plain_text' }, 'inheritance_unproved'],
    [{ precedingVersion: differentVersion }, 'inheritance_unproved'],
    [{ targetRecord: targetMetadata }, 'target_not_proved_absent'],
    [{ targetError: { status: 403, body: absentTarget } }, 'target_not_proved_absent'],
    [{ targetError: { status: 401, body: {} } }, 'target_not_proved_absent'],
    [{ targetError: { status: 404, body: {} } }, 'target_not_proved_absent'],
    [
      {
        targetError: {
          status: 404,
          body: { ...absentTarget, error: 'GetSecretByName', message: 'Target folder not found' },
        },
      },
      'target_not_proved_absent',
    ],
    [{ afterPreflight: now + 60_000 }, 'release_scope'],
  ] as const)('refuses drift before publishing the arm (%o)', async (options, reason) => {
    const io = fixture(options);
    await expect(releaseCallbackSecretCopy(readback(), credentials(), io)).resolves.toMatchObject({
      outcome: 'refused',
      reason,
    });
    expect(io.fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it.each(['legacy_project', 'legacy_service_token', 'unrecognized_bearer'])(
    'refuses %s without sending an exact-name request',
    async defect => {
      const io = fixture({ projectVersion: defect === 'legacy_project' ? 2 : 3 });
      const tokens = credentials();
      if (defect === 'legacy_service_token') tokens.infisicalDescribe = 'st.synthetic.fixture';
      if (defect === 'unrecognized_bearer') tokens.infisicalDescribe = 'synthetic-other-bearer';
      await expect(releaseCallbackSecretCopy(readback(), tokens, io)).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'target_not_proved_absent',
      });
      expect(io.fetch.mock.calls.map(([input]) => input)).not.toContainEqual(
        expect.stringContaining(targetUrl)
      );
      expect(io.fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
    }
  );

  it.each([
    [{ putStatus: 412 }, 'refused', 'arm_exists'],
    [{ losePutResponse: true }, 'reconciliation_required', 'arm_put_unproved'],
  ] as const)('does not retry arm publication (%o)', async (options, outcome, reason) => {
    const io = fixture(options);
    await expect(releaseCallbackSecretCopy(readback(), credentials(), io)).resolves.toMatchObject({
      outcome,
      reason,
    });
    expect(io.fetch.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
  });

  it('discards an arm redirect without following or crediting it', async () => {
    const cancel = vi.fn();
    const armResponse = new Response(new ReadableStream<Uint8Array>({ cancel }), {
      status: 307,
      headers: { location: 'https://redirect.fixture.invalid/arm' },
    });
    const io = fixture({ armResponse });
    await expect(releaseCallbackSecretCopy(readback(), credentials(), io)).resolves.toMatchObject({
      outcome: 'reconciliation_required',
      reason: 'arm_put_unproved',
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(io.fetch).toHaveBeenCalledTimes(7);
    expect(io.fetch.mock.calls.at(-1)?.[1]).toMatchObject({ method: 'PUT', redirect: 'manual' });
  });

  it('accepts only the attributable version-1 target while the pinned Worker still serves', async () => {
    const arm = {
      schema: 'code-review-callback-copy/1',
      source,
      target,
      versionId,
      run,
      challenge,
      releasedAt: now,
      expiresAt: now + 120_000,
      writerIdentityId: identityId,
      writerTokenId: tokenId,
      writerExpiresAt: readback().writer.expiresAt,
    };
    await expect(
      readBackCallbackSecretCopy(arm, credentials(), fixture({ targetRecord: targetMetadata }))
    ).resolves.toMatchObject({
      outcome: 'matched',
      versionId,
      targetVersion: 1,
    });
    await expect(
      readBackCallbackSecretCopy(
        arm,
        credentials(),
        fixture({
          targetRecord: { ...targetMetadata, secretComment: 'different run' },
        })
      )
    ).resolves.toMatchObject({ outcome: 'unproved' });
    await expect(
      readBackCallbackSecretCopy(
        arm,
        credentials(),
        fixture({
          targetRecord: targetMetadata,
          servingVersion: differentVersion,
        })
      )
    ).resolves.toMatchObject({ outcome: 'unproved' });
    const withoutValue = { ...targetMetadata, secretValue: undefined };
    await expect(
      readBackCallbackSecretCopy(arm, credentials(), fixture({ targetRecord: withoutValue }))
    ).resolves.toMatchObject({ outcome: 'matched', targetVersion: 1 });
    for (const targetRecord of [
      { ...targetMetadata, secretValue: 'synthetic-unmasked-value' },
      { ...targetMetadata, secretValueHidden: false },
      { ...targetMetadata, secretPath: '/shared' },
    ]) {
      await expect(
        readBackCallbackSecretCopy(arm, credentials(), fixture({ targetRecord }))
      ).resolves.toMatchObject({ outcome: 'unproved' });
    }
  });
});
