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
const project = '8cf601df-1c5a-4c8f-9e21-7e9af6728b06';
const folder = '/workloads/kilo-code-review-worker';
const source = 'CALLBACK_TOKEN_SECRET';
const target = `${folder}/${source}`;
const script = 'kilo-code-review-worker';
const bucket = 'kilo-code-review-callback-copy-control';
const account = 'e115e769bcdd4c3d66af59d3332cb394';
const workflow = 'Kilo-Org/cloud/.github/workflows/code-review-callback-copy.yml@refs/heads/main';
const scriptUrl = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${script}`;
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
    target: {
      path: target,
      project,
      environment: 'production',
      describeVerified: true,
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
    infisicalDescribe: 'synthetic-infisical-describe',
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
  secretValue: '',
};

function fixture(
  options: {
    putStatus?: number;
    armResponse?: Response;
    losePutResponse?: boolean;
    servingVersion?: string;
    versionBindings?: 'source_drift' | 'control_drift';
    names?: readonly object[];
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
    if (url.href === `${scriptUrl}/schedules`) {
      return Response.json({ success: true, result: { schedules: [{ cron: '* * * * *' }] } });
    }
    if (url.href === `${scriptUrl}/deployments?per_page=1`) {
      clock = options.afterPreflight ?? now;
      return Response.json({
        success: true,
        result: {
          deployments: [
            { versions: [{ version_id: options.servingVersion ?? versionId, percentage: 100 }] },
          ],
        },
      });
    }
    if (`${url.origin}${url.pathname}` === 'https://eu.infisical.com/api/v4/secrets') {
      expect(url.searchParams.get('viewSecretValue')).toBe('false');
      expect(url.searchParams.get('includeImports')).toBe('false');
      expect(url.searchParams.get('secretPath')).toBe(folder);
      return Response.json({ secrets: options.names ?? [] });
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
    [{ servingVersion: differentVersion }, 'serving_version_unproved'],
    [{ versionBindings: 'source_drift' as const }, 'serving_version_unproved'],
    [{ versionBindings: 'control_drift' as const }, 'serving_version_unproved'],
    [{ names: [targetMetadata] }, 'target_not_proved_absent'],
    [{ afterPreflight: now + 60_000 }, 'release_scope'],
  ] as const)('refuses drift before publishing the arm (%o)', async (options, reason) => {
    const io = fixture(options);
    await expect(releaseCallbackSecretCopy(readback(), credentials(), io)).resolves.toMatchObject({
      outcome: 'refused',
      reason,
    });
    expect(io.fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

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
    expect(io.fetch).toHaveBeenCalledTimes(5);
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
      readBackCallbackSecretCopy(arm, credentials(), fixture({ names: [targetMetadata] }))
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
          names: [{ ...targetMetadata, secretComment: 'different run' }],
        })
      )
    ).resolves.toMatchObject({ outcome: 'unproved' });
    await expect(
      readBackCallbackSecretCopy(
        arm,
        credentials(),
        fixture({
          names: [targetMetadata],
          servingVersion: differentVersion,
        })
      )
    ).resolves.toMatchObject({ outcome: 'unproved' });
  });
});
