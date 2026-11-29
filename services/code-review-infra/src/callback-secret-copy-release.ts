import * as z from 'zod';
import {
  CALLBACK_COPY_ARM_KEY,
  CALLBACK_COPY_CRON,
  CALLBACK_COPY_FOLDER,
  CALLBACK_COPY_MAX_WINDOW_MS,
  CALLBACK_COPY_PROJECT,
  CALLBACK_COPY_SOURCE,
  CALLBACK_COPY_STORE,
  CALLBACK_COPY_TARGET,
  CALLBACK_COPY_TOKEN_TTL_SECONDS,
  callbackCopyArm,
  callbackCopyMarker,
  callbackCopyRequest,
  copyRun,
  copyTimestamp,
  copyUuid,
  discardCopyResponse,
  readCallbackCopyJson,
  type CallbackCopyArm,
} from './callback-secret-copy';

const ACCOUNT = 'e115e769bcdd4c3d66af59d3332cb394';
const SCRIPT = 'kilo-code-review-worker';
const CF_SCRIPT_URL = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/${SCRIPT}`;
const INHERIT_UPLOAD_PATH = `/accounts/${ACCOUNT}/workers/workers/${SCRIPT}/versions`;
export const CALLBACK_COPY_BUCKET = 'kilo-code-review-callback-copy-control';
const RELEASE_URL = `https://${ACCOUNT}.r2.cloudflarestorage.com/${CALLBACK_COPY_BUCKET}/${CALLBACK_COPY_ARM_KEY}`;
const REPOSITORY = 'Kilo-Org/cloud';
const REF = 'refs/heads/main';
const ENVIRONMENT = `runtime-copy-${SCRIPT}`;
const AUTHORITY = 'https://token.actions.githubusercontent.com';
const WRITER_AUDIENCE = 'urn:kilo:cloud:code-review-callback-copy';
const WORKFLOW_REF = `${REPOSITORY}/.github/workflows/code-review-callback-copy.yml@${REF}`;
const VALID_FOR_MS = 120_000;
const READBACK_MAX_AGE_MS = 60_000;
const WRITER_CLEANUP_MS = 30_000;
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const githubId = z.string().regex(/^[1-9][0-9]{0,19}$/);

// The independent operator attests privileged readbacks that the narrowly scoped transport cannot
// obtain. The runtime treats the private R2 arm write, not any JWT claim, as this authorization.
const ReviewReadback = z.strictObject({
  versionId: copyUuid,
  scriptEtag: z.string().min(1).max(128),
  challenge: copyUuid,
  readAt: copyTimestamp,
  exclusiveUntil: copyTimestamp,
  approval: z.strictObject({
    repository: z.literal(REPOSITORY),
    ref: z.literal(REF),
    environment: z.literal(ENVIRONMENT),
    commit: sha,
    run: copyRun,
    dispatcherId: z.literal('4062236'),
    reviewerId: githubId.refine(id => id !== '4062236'),
  }),
  inheritance: z.strictObject({
    reviewerId: githubId,
    verifiedAt: copyTimestamp,
    previousDeploymentId: copyUuid,
    enabledDeploymentId: copyUuid,
    upload: z.strictObject({
      method: z.literal('POST'),
      path: z.literal(INHERIT_UPLOAD_PATH),
      resultVersionId: copyUuid,
      binding: z.strictObject({
        type: z.literal('inherit'),
        name: z.literal(CALLBACK_COPY_SOURCE),
        version_id: copyUuid,
      }),
    }),
  }),
  target: z.strictObject({
    path: z.literal(CALLBACK_COPY_TARGET),
    project: z.literal(CALLBACK_COPY_PROJECT),
    environment: z.literal('production'),
    readersVerified: z.literal(true),
    noApplicableImportSyncOrApprovalPolicy: z.literal(true),
  }),
  writer: z.strictObject({
    identityId: copyUuid,
    tokenId: copyUuid,
    expiresAt: copyTimestamp,
    authMethods: z.tuple([z.literal('oidc-auth')]),
    activeTokenIds: z.tuple([copyUuid]),
    permissions: z.tuple([
      z.strictObject({
        action: z.literal('create'),
        environment: z.literal('production'),
        secretPath: z.literal(CALLBACK_COPY_FOLDER),
        secretName: z.literal(CALLBACK_COPY_SOURCE),
      }),
    ]),
    auth: z.strictObject({
      accessTokenTTL: z.literal(CALLBACK_COPY_TOKEN_TTL_SECONDS),
      accessTokenMaxTTL: z.literal(CALLBACK_COPY_TOKEN_TTL_SECONDS),
      accessTokenNumUsesLimit: z.literal(2),
    }),
    oidc: z.strictObject({
      issuer: z.literal(AUTHORITY),
      discoveryUrl: z.literal(AUTHORITY),
      subject: z.literal(`repo:Kilo-Org@201822503/cloud@1145038391:environment:${ENVIRONMENT}`),
      audiences: z.tuple([z.literal(WRITER_AUDIENCE)]),
      claims: z.strictObject({
        repository: z.literal(REPOSITORY),
        repository_id: z.literal('1145038391'),
        repository_owner_id: z.literal('201822503'),
        ref: z.literal(REF),
        ref_type: z.literal('branch'),
        workflow_ref: z.literal(WORKFLOW_REF),
        event_name: z.literal('workflow_dispatch'),
        runner_environment: z.literal('github-hosted'),
        actor_id: z.literal('4062236'),
        environment: z.literal(ENVIRONMENT),
        workflow_sha: sha,
        run_id: githubId,
        run_attempt: z.literal('1'),
      }),
    }),
  }),
});

type ReleaseCredentials = {
  cloudflareMetadata: string;
  infisicalDescribe: string;
  armPutUrl: string;
};
type ReleaseIO = { now: () => number; fetch: typeof fetch };
const defaultIO: ReleaseIO = { now: Date.now, fetch: (url, init) => fetch(url, init) };

const deployment = z.object({
  id: copyUuid,
  created_on: z.iso.datetime({ offset: true }),
  versions: z.tuple([z.object({ version_id: copyUuid, percentage: z.literal(100) })]),
});
type Deployment = z.infer<typeof deployment>;

const servingDeployment = z.object({
  success: z.literal(true),
  result: z.object({ deployments: z.array(deployment).min(1) }),
});

const servingVersion = z.object({
  success: z.literal(true),
  result: z.object({
    id: copyUuid,
    resources: z.object({
      bindings: z.array(
        z.object({
          name: z.string(),
          type: z.string(),
          text: z.string().optional(),
          bucket_name: z.string().optional(),
          jurisdiction: z.string().optional(),
        })
      ),
      script: z.object({ etag: z.string(), handlers: z.array(z.string()) }),
    }),
  }),
});

const schedulesResult = z.object({
  success: z.literal(true),
  result: z.object({ schedules: z.tuple([z.object({ cron: z.literal(CALLBACK_COPY_CRON) })]) }),
});

const targetProject = z.object({
  project: z.object({ id: z.literal(CALLBACK_COPY_PROJECT), version: z.literal(3) }),
});

const missingTarget = z.object({
  reqId: z.string().min(1),
  statusCode: z.literal(404),
  error: z.literal('NotFound'),
  message: z.literal(`Secret with name '${CALLBACK_COPY_SOURCE}' not found`),
});

const targetRecord = z.object({
  secret: z.object({
    secretKey: z.literal(CALLBACK_COPY_SOURCE),
    secretPath: z.literal(CALLBACK_COPY_FOLDER),
    workspace: z.literal(CALLBACK_COPY_PROJECT),
    environment: z.literal('production'),
    type: z.literal('shared'),
    version: z.number().int().positive(),
    secretComment: z.string(),
    secretValueHidden: z.literal(true),
    secretValue: z.literal('<hidden-by-infisical>').optional(),
  }),
});

const describeTokenClaims = z.object({
  authTokenType: z.literal('identityAccessToken'),
  identityId: copyUuid,
  identityAccessTokenId: copyUuid,
});

function isMachineIdentityToken(token: string): boolean {
  if (token.length > 8192 || token.startsWith('st.') || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
    return false;
  }
  try {
    const decoded = atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'));
    return describeTokenClaims.safeParse(JSON.parse(decoded)).success;
  } catch {
    return false;
  }
}

async function getJson(url: string, token: string, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await callbackCopyRequest(fetchImpl, url, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (response.status === 200) return readCallbackCopyJson(response, 256 * 1024);
  await discardCopyResponse(response);
  return undefined;
}

async function getTargetMetadata(token: string, fetchImpl: typeof fetch) {
  // Legacy service tokens can rewrite the request's literal tuple, and legacy projects ignore
  // viewSecretValue on an exact-name GET. The provider validates this same bearer on both reads.
  if (!isMachineIdentityToken(token)) return undefined;
  const project = await getJson(
    `${CALLBACK_COPY_STORE}/api/v1/projects/${CALLBACK_COPY_PROJECT}`,
    token,
    fetchImpl
  );
  if (!targetProject.safeParse(project).success) return undefined;

  const query = new URLSearchParams({
    projectId: CALLBACK_COPY_PROJECT,
    environment: 'production',
    secretPath: CALLBACK_COPY_FOLDER,
    type: 'shared',
    viewSecretValue: 'false',
    expandSecretReferences: 'false',
    includeImports: 'false',
  });
  const response = await callbackCopyRequest(
    fetchImpl,
    `${CALLBACK_COPY_STORE}/api/v4/secrets/${CALLBACK_COPY_SOURCE}?${query.toString()}`,
    { headers: { authorization: `Bearer ${token}` } }
  );
  if (response.status === 404) {
    // The V3 handler checks Describe on this name even when the row is missing. A folder,
    // project, or route error is a different response and cannot authorize the copy.
    const parsed = missingTarget.safeParse(await readCallbackCopyJson(response, 8192));
    return parsed.success ? ('absent' as const) : undefined;
  }
  if (response.status !== 200) {
    await discardCopyResponse(response);
    return undefined;
  }
  const parsed = targetRecord.safeParse(await readCallbackCopyJson(response, 256 * 1024));
  if (!parsed.success) return undefined;
  const { version, secretComment } = parsed.data.secret;
  return { version, secretComment };
}

async function getDeployments(token: string, fetchImpl: typeof fetch, count: 1 | 2) {
  const data = servingDeployment.safeParse(
    await getJson(`${CF_SCRIPT_URL}/deployments?per_page=${count}`, token, fetchImpl)
  );
  return data.success ? data.data.result.deployments : [];
}

function namesOnlyBindings(data: unknown, versionId: string) {
  const version = servingVersion.safeParse(data);
  if (!version.success || version.data.result.id !== versionId) return undefined;
  const { bindings, script } = version.data.result.resources;
  const byName = new Map(bindings.map(binding => [binding.name, binding]));
  return byName.size === bindings.length ? { byName, script } : undefined;
}

function versionMatches(data: unknown, review: z.infer<typeof ReviewReadback>): boolean {
  const version = namesOnlyBindings(data, review.versionId);
  if (!version) return false;
  const { byName, script } = version;
  if (script.etag !== review.scriptEtag || !script.handlers.includes('scheduled')) return false;
  const isBinding = (name: string, type: string, text?: string) => {
    const binding = byName.get(name);
    return binding?.type === type && binding.text === text;
  };
  const control = byName.get('CALLBACK_COPY_CONTROL');
  return (
    isBinding('CF_VERSION_METADATA', 'version_metadata') &&
    isBinding(CALLBACK_COPY_SOURCE, 'secret_text') &&
    isBinding('CALLBACK_COPY_WRITER', 'secret_text') &&
    isBinding('ENVIRONMENT', 'plain_text', 'production') &&
    isBinding('SECRETS_SOURCE', 'plain_text', 'secrets-store') &&
    isBinding('CALLBACK_COPY_RUN', 'plain_text', review.approval.run) &&
    isBinding('CALLBACK_COPY_CHALLENGE', 'plain_text', review.challenge) &&
    isBinding('CALLBACK_COPY_CONTROL', 'r2_bucket') &&
    control?.bucket_name === CALLBACK_COPY_BUCKET &&
    (control.jurisdiction === undefined || control.jurisdiction === 'default')
  );
}

function previousSourceMatches(data: unknown, versionId: string): boolean {
  const previous = namesOnlyBindings(data, versionId);
  const bindings = previous?.byName;
  if (!bindings) return false;
  const source = bindings.get(CALLBACK_COPY_SOURCE);
  const selector = bindings.get('SECRETS_SOURCE');
  const environment = bindings.get('ENVIRONMENT');
  return (
    source?.type === 'secret_text' &&
    source.text === undefined &&
    selector?.type === 'plain_text' &&
    selector.text === 'secrets-store' &&
    environment?.type === 'plain_text' &&
    environment.text === 'production' &&
    ![...bindings.keys()].some(name => name.startsWith('CALLBACK_COPY_'))
  );
}

function inheritanceMatches(
  deployments: readonly Deployment[],
  review: z.infer<typeof ReviewReadback>
): boolean {
  const [active, previous] = deployments;
  const { inheritance, versionId } = review;
  return (
    deployments.length === 2 &&
    active.id === inheritance.enabledDeploymentId &&
    active.versions[0].version_id === versionId &&
    previous.id === inheritance.previousDeploymentId &&
    previous.versions[0].version_id === inheritance.upload.binding.version_id &&
    Date.parse(previous.created_on) <= Date.parse(active.created_on) &&
    Date.parse(active.created_on) <= inheritance.verifiedAt
  );
}

function scopedPutUrl(input: string, now: number): URL | undefined {
  if (input.length > 8192) return undefined;
  const url = new URL(input);
  if (`${url.origin}${url.pathname}` !== RELEASE_URL || url.hash || url.username || url.password) {
    return undefined;
  }
  const q = url.searchParams;
  const keys = [...q.keys()];
  if (new Set(keys).size !== keys.length) return undefined;
  const allowed = [
    'X-Amz-Algorithm',
    'X-Amz-Credential',
    'X-Amz-Date',
    'X-Amz-Expires',
    'X-Amz-Signature',
    'X-Amz-SignedHeaders',
    'X-Amz-Security-Token',
    'X-Amz-Content-Sha256',
    'x-id',
  ];
  if (keys.some(key => !allowed.includes(key))) return undefined;
  if (q.has('x-id') && q.get('x-id') !== 'PutObject') return undefined;
  if (q.has('X-Amz-Content-Sha256') && q.get('X-Amz-Content-Sha256') !== 'UNSIGNED-PAYLOAD') {
    return undefined;
  }
  const timestamp = q
    .get('X-Amz-Date')
    ?.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z');
  const signedAt = timestamp === undefined ? NaN : Date.parse(timestamp);
  const ttl = q.get('X-Amz-Expires');
  const expiresAt = ttl !== null && /^\d{1,3}$/.test(ttl) ? signedAt + Number(ttl) * 1000 : NaN;
  return q.get('X-Amz-Algorithm') === 'AWS4-HMAC-SHA256' &&
    Boolean(q.get('X-Amz-Credential')) &&
    /^[a-f0-9]{64}$/.test(q.get('X-Amz-Signature') ?? '') &&
    q.get('X-Amz-SignedHeaders') === 'host;if-none-match' &&
    signedAt <= now &&
    now < expiresAt &&
    expiresAt - signedAt <= CALLBACK_COPY_MAX_WINDOW_MS
    ? url
    : undefined;
}

function releaseTimeValid(review: z.infer<typeof ReviewReadback>, now: number): boolean {
  const expiresAt = now + VALID_FOR_MS;
  return (
    now >= review.readAt &&
    now - review.readAt <= READBACK_MAX_AGE_MS &&
    review.inheritance.verifiedAt <= review.readAt &&
    now - review.inheritance.verifiedAt <= READBACK_MAX_AGE_MS &&
    expiresAt + WRITER_CLEANUP_MS < review.exclusiveUntil &&
    expiresAt + WRITER_CLEANUP_MS < review.writer.expiresAt &&
    review.writer.expiresAt - now <= CALLBACK_COPY_TOKEN_TTL_SECONDS * 1000
  );
}

export async function releaseCallbackSecretCopy(
  input: unknown,
  credentials: ReleaseCredentials,
  io = defaultIO
) {
  const parsed = ReviewReadback.safeParse(input);
  if (!parsed.success) return { outcome: 'refused', reason: 'readback_scope' } as const;
  const review = parsed.data;
  const { approval, inheritance, writer, versionId, challenge } = review;
  const previousVersionId = inheritance.upload.binding.version_id;
  const result = (outcome: 'refused' | 'released' | 'reconciliation_required', reason: string) => ({
    outcome,
    reason,
    versionId,
    source: CALLBACK_COPY_SOURCE,
    target: CALLBACK_COPY_TARGET,
  });
  if (
    `${writer.oidc.claims.run_id}:1` !== approval.run ||
    writer.oidc.claims.workflow_sha !== approval.commit ||
    writer.activeTokenIds[0] !== writer.tokenId
  ) {
    return result('refused', 'writer_run_scope');
  }
  if (
    inheritance.reviewerId !== approval.reviewerId ||
    inheritance.upload.resultVersionId !== versionId ||
    previousVersionId === versionId ||
    inheritance.previousDeploymentId === inheritance.enabledDeploymentId
  ) {
    return result('refused', 'inheritance_scope');
  }
  const { cloudflareMetadata, infisicalDescribe, armPutUrl } = credentials;
  try {
    if (
      !cloudflareMetadata ||
      !infisicalDescribe ||
      !scopedPutUrl(armPutUrl, io.now()) ||
      !releaseTimeValid(review, io.now())
    ) {
      return result('refused', 'release_scope');
    }
    const [version, previous, schedules, target] = await Promise.all([
      getJson(`${CF_SCRIPT_URL}/versions/${versionId}`, cloudflareMetadata, io.fetch),
      getJson(`${CF_SCRIPT_URL}/versions/${previousVersionId}`, cloudflareMetadata, io.fetch),
      getJson(`${CF_SCRIPT_URL}/schedules`, cloudflareMetadata, io.fetch),
      getTargetMetadata(infisicalDescribe, io.fetch),
    ]);
    if (!versionMatches(version, review) || !schedulesResult.safeParse(schedules).success) {
      return result('refused', 'serving_version_unproved');
    }
    if (
      !previousSourceMatches(previous, previousVersionId) ||
      !inheritanceMatches(await getDeployments(cloudflareMetadata, io.fetch, 2), review)
    ) {
      return result('refused', 'inheritance_unproved');
    }
    if (target !== 'absent') {
      return result('refused', 'target_not_proved_absent');
    }
  } catch {
    return result('refused', 'readback_unproved');
  }
  try {
    const now = io.now();
    const url = scopedPutUrl(armPutUrl, now);
    if (!url || !releaseTimeValid(review, now)) return result('refused', 'release_scope');
    const arm = callbackCopyArm.parse({
      schema: 'code-review-callback-copy/1',
      source: CALLBACK_COPY_SOURCE,
      target: CALLBACK_COPY_TARGET,
      versionId,
      run: approval.run,
      challenge,
      releasedAt: now,
      expiresAt: now + VALID_FOR_MS,
      writerIdentityId: writer.identityId,
      writerTokenId: writer.tokenId,
      writerExpiresAt: writer.expiresAt,
    });
    const response = await callbackCopyRequest(io.fetch, url.toString(), {
      method: 'PUT',
      headers: { 'if-none-match': '*' },
      body: JSON.stringify(arm),
    });
    await discardCopyResponse(response);
    if (response.status === 200) return result('released', 'arm_created');
    if (response.status === 412) return result('refused', 'arm_exists');
  } catch {
    // An uncertain request could have published the arm; never retry it.
  }
  return result('reconciliation_required', 'arm_put_unproved');
}

export async function readBackCallbackSecretCopy(
  input: unknown,
  credentials: Pick<ReleaseCredentials, 'cloudflareMetadata' | 'infisicalDescribe'>,
  io = defaultIO
) {
  const parsed = callbackCopyArm.safeParse(input);
  if (!parsed.success) return { outcome: 'unproved' } as const;
  const arm: CallbackCopyArm = parsed.data;
  const receipt = {
    versionId: arm.versionId,
    source: CALLBACK_COPY_SOURCE,
    target: CALLBACK_COPY_TARGET,
  };
  try {
    const target = await getTargetMetadata(credentials.infisicalDescribe, io.fetch);
    if (
      target &&
      target !== 'absent' &&
      target.version === 1 &&
      target.secretComment === callbackCopyMarker(arm) &&
      (await getDeployments(credentials.cloudflareMetadata, io.fetch, 1))[0]?.versions[0]
        .version_id === arm.versionId
    ) {
      return { ...receipt, outcome: 'matched', targetVersion: 1 } as const;
    }
  } catch {
    // An unreadable or changed record never counts as proof.
  }
  return { ...receipt, outcome: 'unproved' } as const;
}
