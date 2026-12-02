import { Buffer } from 'node:buffer';
import * as z from 'zod';

export const CALLBACK_COPY_CRON = '* * * * *';
export const CALLBACK_COPY_SOURCE = 'CALLBACK_TOKEN_SECRET';
export const CALLBACK_COPY_FOLDER = '/workloads/kilo-code-review-worker';
export const CALLBACK_COPY_TARGET = '/workloads/kilo-code-review-worker/CALLBACK_TOKEN_SECRET';
export const CALLBACK_COPY_PROJECT = '8cf601df-1c5a-4c8f-9e21-7e9af6728b06';
export const CALLBACK_COPY_STORE = 'https://eu.infisical.com';
export const CALLBACK_COPY_ARM_KEY = 'arm';
const CLAIM_KEY = 'claim';
export const CALLBACK_COPY_MAX_WINDOW_MS = 5 * 60_000;
export const CALLBACK_COPY_TOKEN_TTL_SECONDS = 2700;
const CALL_TIMEOUT_MS = 10_000;
const MAX_VALUE_BYTES = 65_536;
const MAX_ARM_BYTES = 2048;

export const copyUuid = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
export const copyRun = z.string().regex(/^[1-9][0-9]{0,19}:1$/);
export const copyTimestamp = z.number().int().positive();
export const callbackCopyArm = z.strictObject({
  schema: z.literal('code-review-callback-copy/1'),
  source: z.literal(CALLBACK_COPY_SOURCE),
  target: z.literal(CALLBACK_COPY_TARGET),
  versionId: copyUuid,
  run: copyRun,
  challenge: copyUuid,
  releasedAt: copyTimestamp,
  expiresAt: copyTimestamp,
  writerIdentityId: copyUuid,
  writerTokenId: copyUuid,
  writerExpiresAt: copyTimestamp,
});
export type CallbackCopyArm = z.infer<typeof callbackCopyArm>;

export type CallbackCopyBindings = {
  ENVIRONMENT?: string;
  CF_VERSION_METADATA?: { id: string };
  CALLBACK_COPY_CONTROL?: R2Bucket;
  CALLBACK_COPY_RUN?: string;
  CALLBACK_COPY_CHALLENGE?: string;
  CALLBACK_COPY_WRITER?: string;
};

type CopyIO = { now: () => number; fetch: typeof fetch };

/** The one-shot copy wrapper holds the source as a plain secret binding, not an STS bundle. */
type CallbackCopySourceEnv = { CALLBACK_TOKEN_SECRET?: string };

async function readCopySource(env: CallbackCopySourceEnv): Promise<string> {
  const value = env.CALLBACK_TOKEN_SECRET;
  if (value === undefined) throw new Error('CALLBACK_TOKEN_SECRET is not configured');
  return value;
}

const WriterClaims = z.object({
  identityId: copyUuid,
  identityAccessTokenId: copyUuid,
  exp: copyTimestamp,
});

export function callbackCopyWriterMatchesArm(token: string, arm: CallbackCopyArm): boolean {
  if (token.length > 8192 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return false;
  const payload = token.split('.')[1];
  try {
    // This only correlates the immutable secret binding to the independently verified issuance.
    // Infisical authenticates the bearer and enforces its permissions on the actual Create.
    const decoded = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const result = WriterClaims.safeParse(JSON.parse(decoded));
    return (
      result.success &&
      result.data.identityId === arm.writerIdentityId &&
      result.data.identityAccessTokenId === arm.writerTokenId &&
      result.data.exp * 1000 === arm.writerExpiresAt
    );
  } catch {
    return false;
  }
}

export function callbackCopyMarker({ run, versionId, challenge }: CallbackCopyArm): string {
  return `code-review-callback-copy:${run}:${versionId}:${challenge}`;
}

export function callbackCopyMetadataUrl(): string {
  const query = new URLSearchParams({
    projectId: CALLBACK_COPY_PROJECT,
    environment: 'production',
    secretPath: CALLBACK_COPY_FOLDER,
    viewSecretValue: 'false',
    expandSecretReferences: 'false',
    includeImports: 'false',
    includePersonalOverrides: 'false',
    recursive: 'false',
  });
  return `${CALLBACK_COPY_STORE}/api/v4/secrets?${query.toString()}`;
}

export async function callbackCopyRequest(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit
): Promise<Response> {
  const response = await fetchImpl(url, {
    ...init,
    redirect: 'manual',
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (response.status >= 300 && response.status < 400) {
    await discardCopyResponse(response);
    throw new Error('copy_redirect_refused');
  }
  return response;
}

export async function discardCopyResponse(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

export async function readCallbackCopyJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(text + decoder.decode());
      const value: unknown = chunk.value;
      if (!(value instanceof Uint8Array)) return undefined;
      bytes += value.byteLength;
      if (bytes > maxBytes) return undefined;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function revokeCallbackCopyWriter(token: string, fetchImpl: typeof fetch) {
  let revoked = false;
  let denialProved = false;
  try {
    const response = await callbackCopyRequest(
      fetchImpl,
      `${CALLBACK_COPY_STORE}/api/v1/auth/token/revoke`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accessToken: token }),
      }
    );
    revoked = response.status === 200;
    await discardCopyResponse(response);
  } catch {
    // A denial can still be observed, but cannot by itself prove successful revocation.
  }
  try {
    const response = await callbackCopyRequest(fetchImpl, callbackCopyMetadataUrl(), {
      headers: { authorization: `Bearer ${token}` },
    });
    denialProved = response.status === 401;
    await discardCopyResponse(response);
  } catch {
    // Preserve any successful revoke, but keep the missing denial unproved.
  }
  return { revoked, denialProved };
}

const CreatedSecret = z.object({
  secret: z.object({
    secretKey: z.literal(CALLBACK_COPY_SOURCE),
    version: z.literal(1),
    workspace: z.literal(CALLBACK_COPY_PROJECT),
    environment: z.literal('production'),
    type: z.literal('shared'),
    secretValue: z.string(),
  }),
  approval: z.never().optional(),
});

async function createCallbackCopy(
  arm: CallbackCopyArm,
  token: string,
  value: string,
  fetchImpl: typeof fetch
) {
  const response = await callbackCopyRequest(
    fetchImpl,
    `${CALLBACK_COPY_STORE}/api/v4/secrets/CALLBACK_TOKEN_SECRET`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: CALLBACK_COPY_PROJECT,
        environment: 'production',
        secretPath: CALLBACK_COPY_FOLDER,
        type: 'shared',
        secretValue: value,
        secretComment: callbackCopyMarker(arm),
      }),
    }
  );
  if (response.status !== 200) {
    await discardCopyResponse(response);
    return [400, 401, 403, 404, 409, 422].includes(response.status)
      ? 'create_refused'
      : 'create_unproved';
  }
  const created = CreatedSecret.safeParse(await readCallbackCopyJson(response, 512 * 1024));
  return created.success && created.data.secret.secretValue === value
    ? 'created'
    : 'create_unproved';
}

function valueCanBeCopied(value: string): boolean {
  // Infisical trims values (preserving only one final newline) and expands secret references.
  const trimmed = value.at(-1) === '\n' ? `${value.trim()}\n` : value.trim();
  return (
    value.length > 0 &&
    value.length <= MAX_VALUE_BYTES &&
    value === trimmed &&
    value.isWellFormed() &&
    !value.includes('${') &&
    Buffer.byteLength(value, 'utf8') <= MAX_VALUE_BYTES
  );
}

type Outcome =
  | 'unarmed'
  | 'refused'
  | 'already_claimed'
  | 'stopped'
  | 'created'
  | 'reconciliation_required';

export async function runCallbackSecretCopy(
  controller: Pick<ScheduledController, 'cron' | 'scheduledTime'>,
  env: CallbackCopyBindings & CallbackCopySourceEnv,
  io: CopyIO = { now: Date.now, fetch: (url, init) => fetch(url, init) }
) {
  const {
    CALLBACK_COPY_CONTROL: control,
    CALLBACK_COPY_RUN: run,
    CALLBACK_COPY_CHALLENGE: challenge,
  } = env;
  const version = copyUuid.safeParse(env.CF_VERSION_METADATA?.id);
  const receipt = (
    outcome: Outcome,
    reason: string,
    revoke = { revoked: false, denialProved: false }
  ) => ({
    event: 'code_review_callback_secret_copy',
    source: CALLBACK_COPY_SOURCE,
    target: CALLBACK_COPY_TARGET,
    versionId: version.success ? version.data : null,
    outcome,
    reason,
    ...revoke,
  });
  if (!control || !run || !challenge) return receipt('unarmed', 'not_configured');
  if (
    controller.cron !== CALLBACK_COPY_CRON ||
    env.ENVIRONMENT !== 'production' ||
    env.SECRETS_SOURCE !== 'secrets-store' ||
    !version.success ||
    !copyRun.safeParse(run).success ||
    !copyUuid.safeParse(challenge).success
  ) {
    return receipt('refused', 'scope_mismatch');
  }

  let arm: CallbackCopyArm;
  let token: string;
  try {
    const object = await control.get(CALLBACK_COPY_ARM_KEY);
    if (!object) return receipt('unarmed', 'arm_absent');
    if (object.size > MAX_ARM_BYTES) {
      await object.body.cancel().catch(() => undefined);
      return receipt('refused', 'invalid_arm');
    }
    const parsed = callbackCopyArm.safeParse(await object.json<unknown>());
    if (!parsed.success) return receipt('refused', 'invalid_arm');
    arm = parsed.data;
    if (arm.versionId !== version.data || arm.run !== run || arm.challenge !== challenge) {
      return receipt('refused', 'arm_scope_mismatch');
    }
    const now = io.now();
    if (
      !Number.isSafeInteger(controller.scheduledTime) ||
      controller.scheduledTime < arm.releasedAt ||
      controller.scheduledTime > now ||
      arm.expiresAt - arm.releasedAt > CALLBACK_COPY_MAX_WINDOW_MS ||
      now + CALL_TIMEOUT_MS >= arm.expiresAt ||
      arm.expiresAt + 2 * CALL_TIMEOUT_MS >= arm.writerExpiresAt ||
      arm.writerExpiresAt - arm.releasedAt > CALLBACK_COPY_TOKEN_TTL_SECONDS * 1000
    ) {
      return receipt('refused', 'window_closed');
    }
    const writer = env.CALLBACK_COPY_WRITER;
    if (typeof writer !== 'string' || !callbackCopyWriterMatchesArm(writer, arm)) {
      return receipt('refused', 'writer_mismatch');
    }
    token = writer;
    const claimed = await control.put(CLAIM_KEY, callbackCopyMarker(arm), {
      onlyIf: new Headers({ 'if-none-match': '*' }),
    });
    if (!claimed) return receipt('already_claimed', 'claim_exists');
  } catch {
    return receipt('refused', 'control_unproved');
  }

  let result = 'source_unreadable';
  try {
    if (io.now() + CALL_TIMEOUT_MS >= arm.expiresAt) {
      result = 'window_closed';
    } else {
      const value = await readCopySource(env);
      if (!valueCanBeCopied(value)) {
        result = 'source_not_copyable';
      } else if (io.now() + CALL_TIMEOUT_MS >= arm.expiresAt) {
        result = 'window_closed';
      } else {
        result = 'create_unproved';
        result = await createCallbackCopy(arm, token, value, io.fetch);
      }
    }
  } catch {
    // The phase's fixed result survives an exception; never report exception text.
  }
  const revoke = await revokeCallbackCopyWriter(token, io.fetch);
  if (!revoke.revoked || !revoke.denialProved || result === 'create_unproved') {
    return receipt('reconciliation_required', result, revoke);
  }
  return receipt(result === 'created' ? 'created' : 'stopped', result, revoke);
}
