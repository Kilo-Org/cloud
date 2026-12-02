import { env as bindings } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CALLBACK_COPY_ARM_KEY,
  CALLBACK_COPY_PROJECT,
  CALLBACK_COPY_SOURCE,
  CALLBACK_COPY_STORE,
  CALLBACK_COPY_TARGET,
  callbackCopyMarker,
  runCallbackSecretCopy,
  type CallbackCopyArm,
} from '../../src/callback-secret-copy';
import type { Env } from '../../src/types';

/** The claim key is private to the copy module; the tests only read it back. */
const CLAIM_KEY = 'claim';

const VERSION_ID = '22222222-2222-4222-8222-222222222222';
const RUN = '9000000001:1';
const CHALLENGE = '33333333-3333-4333-8333-333333333333';
const IDENTITY_ID = '44444444-4444-4444-8444-444444444444';
const TOKEN_ID = '55555555-5555-4555-8555-555555555555';
const NOW = Date.parse('2026-11-29T10:00:00Z');

/** An unmistakably fake source value, so a receipt or a claim holding it is visible as a leak. */
const SOURCE_VALUE = 'synthetic-callback-secret-not-a-credential';

const base64url = (text: string) =>
  btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

/** The synthetic writer credential: a compact JWT whose payload carries the fixture IDs only. */
const WRITER_EXPIRES_AT = NOW + 2_400_000;
const WRITER = [
  base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
  base64url(
    JSON.stringify({
      identityId: IDENTITY_ID,
      identityAccessTokenId: TOKEN_ID,
      exp: Math.floor(WRITER_EXPIRES_AT / 1000),
    })
  ),
  'synthetic-signature',
].join('.');

/**
 * One reviewed arm record: a four-minute window inside the five-minute maximum, a writer TTL under
 * 2700 seconds, and every identifier a fixture. Each test overrides only what it proves.
 */
const arm = (overrides: Partial<CallbackCopyArm> = {}): CallbackCopyArm => ({
  schema: 'code-review-callback-copy/1',
  source: CALLBACK_COPY_SOURCE,
  target: CALLBACK_COPY_TARGET,
  versionId: VERSION_ID,
  run: RUN,
  challenge: CHALLENGE,
  releasedAt: NOW - 30_000,
  expiresAt: NOW + 240_000,
  writerIdentityId: IDENTITY_ID,
  writerTokenId: TOKEN_ID,
  writerExpiresAt: WRITER_EXPIRES_AT,
  ...overrides,
});

/**
 * The test Worker's own bindings plus the copy inputs. The cast is the fixture boundary: the copy
 * module owns the binding types, and this file must not restate them.
 */
const copyEnv = (overrides: Record<string, unknown> = {}): Env =>
  ({
    ...bindings,
    ENVIRONMENT: 'production',
    SECRETS_SOURCE: 'secrets-store',
    CF_VERSION_METADATA: { id: VERSION_ID },
    CALLBACK_COPY_RUN: RUN,
    CALLBACK_COPY_CHALLENGE: CHALLENGE,
    CALLBACK_COPY_WRITER: WRITER,
    CALLBACK_TOKEN_SECRET: SOURCE_VALUE,
    ...overrides,
  }) as unknown as Env;

const control = () => bindings.CALLBACK_COPY_CONTROL as R2Bucket;

const putArm = (record: CallbackCopyArm) =>
  control().put(CALLBACK_COPY_ARM_KEY, JSON.stringify(record));

type ProviderKind = 'create' | 'revoke' | 'read';
type ProviderCall = {
  kind: ProviderKind;
  method: string;
  url: string;
  authorization: string | null;
  body: string | null;
  json: unknown;
};

interface ProviderOptions {
  create?: () => Response;
  /** Status of the revoke POST; anything but 200 leaves the writer valid. */
  revokeStatus?: number;
  /** Forces the metadata status instead of the stateful 403-before/401-after answer. */
  denyStatus?: number;
  /** Records the Create, then drops the response as if the network failed after the commit. */
  createDropped?: boolean;
}

/**
 * A fixed provider stand-in for `io.fetch`: the Create POST answers with the reviewed reply, the
 * revoke answers `200`, and a metadata read by the writer is denied — `403` while the writer is
 * valid, `401` once the revoke succeeded. It records each call, including the writer credential,
 * so a test can prove which credential went where and that no request was made at all.
 */
const provider = (options: ProviderOptions = {}) => {
  const calls: ProviderCall[] = [];
  let revoked = false;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body =
      request.method === 'GET' || request.method === 'HEAD' ? null : await request.clone().text();
    const kind = classify(request, body);
    calls.push({
      kind,
      method: request.method,
      url: request.url,
      authorization: request.headers.get('authorization'),
      body,
      json: parseJson(body),
    });
    if (kind === 'create') {
      if (options.createDropped) throw new TypeError('create response dropped after the commit');
      return (
        options.create?.() ??
        Response.json({
          secret: {
            secretKey: CALLBACK_COPY_SOURCE,
            version: 1,
            workspace: CALLBACK_COPY_PROJECT,
            environment: 'production',
            type: 'shared',
            secretValue: SOURCE_VALUE,
          },
        })
      );
    }
    if (kind === 'revoke') {
      const status = options.revokeStatus ?? 200;
      if (status === 200) revoked = true;
      return Response.json(status === 200 ? { ok: true } : { error: 'revoke_failed' }, { status });
    }
    return Response.json(
      { error: 'forbidden' },
      { status: options.denyStatus ?? (revoked ? 401 : 403) }
    );
  }) as typeof fetch;
  return {
    fetch: fetchImpl,
    calls,
    kindOf: (kind: ProviderKind) => calls.filter(call => call.kind === kind),
  };
};

const parseJson = (body: string | null): unknown => {
  if (body === null) return null;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
};

const classify = (request: Request, body: string | null): ProviderKind => {
  if (request.method === 'POST' && body !== null && body.includes('"secretValue"')) return 'create';
  if (/(token|revoke|identity)/i.test(new URL(request.url).pathname)) return 'revoke';
  return 'read';
};

const controller = (cron = '* * * * *') => ({ cron, scheduledTime: NOW });

interface RunOptions {
  env?: Record<string, unknown>;
  cron?: string;
}

/** One cron invocation of the copy on the frozen clock and the given provider stand-in. */
const run = (providerFetch: typeof fetch, options: RunOptions = {}) =>
  runCallbackSecretCopy(controller(options.cron), copyEnv(options.env), {
    now: () => NOW,
    fetch: providerFetch,
  });

const readClaim = async () => {
  const object = await control().get(CLAIM_KEY);
  return object === null ? null : await object.text();
};

const ARM_MISMATCHES: [string, Partial<CallbackCopyArm>][] = [
  ['run', { run: '9000000002:1' }],
  ['challenge', { challenge: '66666666-6666-4666-8666-666666666666' }],
  ['versionId', { versionId: '77777777-7777-4777-8777-777777777777' }],
];

const SCOPE_MISMATCHES: [string, RunOptions][] = [
  ['another cron', { cron: '*/5 * * * *' }],
  ['a non-production environment', { env: { ENVIRONMENT: 'staging' } }],
  ['the STS secret source', { env: { SECRETS_SOURCE: 'sts' } }],
];

const RECEIPT_FIELDS = [
  'denialProved',
  'event',
  'outcome',
  'reason',
  'revoked',
  'source',
  'target',
  'versionId',
];

beforeEach(async () => {
  await control().delete([CALLBACK_COPY_ARM_KEY, CLAIM_KEY]);
});

afterEach(async () => {
  await control().delete([CALLBACK_COPY_ARM_KEY, CLAIM_KEY]);
});

describe('runCallbackSecretCopy on the cron trigger', () => {
  it('does nothing while the control bucket holds no arm', async () => {
    const fake = provider();
    const receipt = await run(fake.fetch);

    expect(receipt.outcome).toBe('unarmed');
    expect(receipt.reason).toBe('arm_absent');
    expect(fake.calls).toEqual([]);
    expect(await readClaim()).toBeNull();
  });

  it('does nothing without the control binding', async () => {
    const fake = provider();
    const receipt = await run(fake.fetch, { env: { CALLBACK_COPY_CONTROL: undefined } });

    expect(receipt.outcome).toBe('unarmed');
    expect(receipt.reason).toBe('not_configured');
    expect(receipt.versionId).toBe(VERSION_ID);
    expect(fake.calls).toEqual([]);
  });

  it.each(ARM_MISMATCHES)(
    'refuses an arm whose %s differs, without one provider write',
    async (_field, mismatch) => {
      const fake = provider();
      await putArm(arm(mismatch));
      const receipt = await run(fake.fetch);

      expect(receipt.outcome).toBe('refused');
      expect(receipt.reason).toBe('arm_scope_mismatch');
      expect(fake.calls).toEqual([]);
      expect(await readClaim()).toBeNull();
    }
  );

  it('refuses a writer that does not match the arm, without one provider write', async () => {
    const fake = provider();
    await putArm(arm({ writerTokenId: '88888888-8888-4888-8888-888888888888' }));
    const receipt = await run(fake.fetch);

    expect(receipt.outcome).toBe('refused');
    expect(receipt.reason).toBe('writer_mismatch');
    expect(fake.calls).toEqual([]);
    expect(await readClaim()).toBeNull();
  });

  it('refuses an arm whose release window already closed, without one provider write', async () => {
    const fake = provider();
    await putArm(arm({ expiresAt: NOW - 1 }));
    const receipt = await run(fake.fetch);

    expect(receipt.outcome).toBe('refused');
    expect(receipt.reason).toBe('window_closed');
    expect(fake.calls).toEqual([]);
    expect(await readClaim()).toBeNull();
  });

  it.each(SCOPE_MISMATCHES)('refuses %s before reading the arm', async (_case, options) => {
    const fake = provider();
    await putArm(arm());
    const receipt = await run(fake.fetch, options);

    expect(receipt.outcome).toBe('refused');
    expect(receipt.reason).toBe('scope_mismatch');
    expect(fake.calls).toEqual([]);
    expect(await readClaim()).toBeNull();
  });

  it('creates once, names the version, keeps no value, and leaves the claim', async () => {
    const fake = provider();
    await putArm(arm());
    const receipt = await run(fake.fetch);

    expect(receipt.outcome).toBe('created');
    expect(receipt.reason).toBe('created');
    expect(receipt.event).toBe('code_review_callback_secret_copy');
    expect(Object.keys(receipt).sort()).toEqual(RECEIPT_FIELDS);
    expect(receipt.versionId).toBe(VERSION_ID);
    expect(receipt.source).toBe(CALLBACK_COPY_SOURCE);
    expect(receipt.target).toBe(CALLBACK_COPY_TARGET);
    expect(receipt.revoked).toBe(true);
    expect(receipt.denialProved).toBe(true);
    expect(JSON.stringify(receipt)).not.toContain(SOURCE_VALUE);
    expect(JSON.stringify(receipt)).not.toContain(WRITER);

    const creates = fake.kindOf('create');
    expect(creates).toHaveLength(1);
    expect(creates[0].body ?? '').toContain(SOURCE_VALUE);
    expect(creates[0].body ?? '').toContain(`"secretComment":"${callbackCopyMarker(arm())}"`);

    const revokes = fake.kindOf('revoke');
    expect(revokes).toHaveLength(1);
    expect(revokes[0].body ?? '').toContain(WRITER);
    expect(revokes[0].body ?? '').not.toContain(SOURCE_VALUE);
    expect(fake.kindOf('read')).toHaveLength(1);

    expect(await readClaim()).toBe(callbackCopyMarker(arm()));
  });

  it('creates at most once when two invocations race on the same arm', async () => {
    const fake = provider();
    await putArm(arm());

    const receipts = await Promise.all([run(fake.fetch), run(fake.fetch)]);

    expect(receipts.map(receipt => receipt.outcome).sort()).toEqual(['already_claimed', 'created']);
    expect(receipts.find(receipt => receipt.outcome === 'already_claimed')?.reason).toBe(
      'claim_exists'
    );
    expect(fake.kindOf('create')).toHaveLength(1);
    expect(fake.kindOf('revoke')).toHaveLength(1);
    expect(await readClaim()).toBe(callbackCopyMarker(arm()));
  });

  it('refuses a conflicting create without overwriting and stops the copy', async () => {
    const fake = provider({
      create: () => Response.json({ error: 'secret already exists' }, { status: 409 }),
    });
    await putArm(arm());
    const receipt = await run(fake.fetch);

    expect(receipt.outcome).toBe('stopped');
    expect(receipt.reason).toBe('create_refused');
    expect(receipt.revoked).toBe(true);
    expect(receipt.denialProved).toBe(true);
    expect(JSON.stringify(receipt)).not.toContain(SOURCE_VALUE);
    // One attempt with the synthetic value, no retry and no write that could replace the value.
    const creates = fake.kindOf('create');
    expect(creates).toHaveLength(1);
    expect(creates[0].body ?? '').toContain(SOURCE_VALUE);
    expect(fake.kindOf('revoke')).toHaveLength(1);
  });

  it('asks for reconciliation when the revocation is not proven', async () => {
    const fake = provider({ denyStatus: 403 });
    await putArm(arm());
    const receipt = await run(fake.fetch);

    expect(receipt.outcome).toBe('reconciliation_required');
    expect(receipt.reason).toBe('created');
    expect(receipt.revoked).toBe(true);
    expect(receipt.denialProved).toBe(false);
    expect(fake.kindOf('create')).toHaveLength(1);
    expect(fake.kindOf('read')).toHaveLength(1);
  });

  it('uses the armed dummy writer for the create and the metadata read, and only in the revoke body', async () => {
    const fake = provider();
    await putArm(arm());
    const receipt = await run(fake.fetch);

    expect(receipt.outcome).toBe('created');
    const [create] = fake.kindOf('create');
    const [revoke] = fake.kindOf('revoke');
    const [read] = fake.kindOf('read');
    expect(create.authorization).toBe(`Bearer ${WRITER}`);
    expect(create.json).toMatchObject({
      secretValue: SOURCE_VALUE,
      secretComment: callbackCopyMarker(arm()),
    });
    expect(revoke.authorization).toBeNull();
    expect(revoke.json).toEqual({ accessToken: WRITER });
    expect(read.authorization).toBe(`Bearer ${WRITER}`);
    for (const call of fake.calls) {
      expect(call.authorization === null || call.authorization === `Bearer ${WRITER}`).toBe(true);
      expect(call.authorization ?? '').not.toContain(SOURCE_VALUE);
      if (call.kind !== 'revoke') expect(call.body ?? '').not.toContain(WRITER);
    }
  });

  it('answers the valid writer 403 until the explicit revoke and 401 only after it', async () => {
    const fake = provider();
    const metadata = () =>
      fake.fetch(`${CALLBACK_COPY_STORE}/api/v4/secrets?projectId=${CALLBACK_COPY_PROJECT}`, {
        headers: { authorization: `Bearer ${WRITER}` },
      });
    expect((await metadata()).status).toBe(403);

    await putArm(arm());
    const receipt = await run(fake.fetch);

    expect(receipt.outcome).toBe('created');
    expect(receipt.revoked).toBe(true);
    expect(receipt.denialProved).toBe(true);
    expect((await metadata()).status).toBe(401);
  });

  it('cannot prove cleanup from a 401 when the revoke itself failed', async () => {
    const fake = provider({ revokeStatus: 500, denyStatus: 401 });
    await putArm(arm());
    const receipt = await run(fake.fetch);

    expect(receipt.outcome).toBe('reconciliation_required');
    expect(receipt.reason).toBe('created');
    expect(receipt.revoked).toBe(false);
    expect(receipt.denialProved).toBe(true);
    expect(JSON.stringify(receipt)).not.toContain(SOURCE_VALUE);
    expect(fake.kindOf('create')).toHaveLength(1);
    expect(fake.kindOf('revoke')).toHaveLength(1);
  });

  it('reconciles a create whose response was lost, keeps the claim, and never retries', async () => {
    const fake = provider({ createDropped: true });
    await putArm(arm());
    const receipt = await run(fake.fetch);

    expect(receipt.outcome).toBe('reconciliation_required');
    expect(receipt.reason).toBe('create_unproved');
    expect(receipt.revoked).toBe(true);
    expect(receipt.denialProved).toBe(true);
    expect(JSON.stringify(receipt)).not.toContain(SOURCE_VALUE);

    // The commit was recorded once, then its answer was lost.
    const creates = fake.kindOf('create');
    expect(creates).toHaveLength(1);
    expect(creates[0].json).toMatchObject({
      secretValue: SOURCE_VALUE,
      secretComment: callbackCopyMarker(arm()),
    });
    expect(fake.kindOf('revoke')[0].json).toEqual({ accessToken: WRITER });
    expect(fake.kindOf('read')[0].authorization).toBe(`Bearer ${WRITER}`);
    expect(await readClaim()).toBe(callbackCopyMarker(arm()));

    // The claim survives, so the next tick refuses instead of creating a second time.
    const next = await run(fake.fetch);
    expect(next.outcome).toBe('already_claimed');
    expect(next.reason).toBe('claim_exists');
    expect(fake.kindOf('create')).toHaveLength(1);
  });
});
