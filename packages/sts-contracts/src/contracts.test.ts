import { describe, expect, it } from 'vitest';
import {
  AUDIT_BATCH_MAX_COMPRESSED_BYTES,
  AUDIT_BATCH_MAX_DECOMPRESSED_BYTES,
  AUDIT_QUEUE_DLQ_SUFFIX,
  AUDIT_QUEUE_PREFIX,
  AUDIT_QUEUES,
  AUDIT_SHARD_COUNT,
  ArchivedBatchSchema,
  AuditBatchDecompressionLimitError,
  AuditBatchSchema,
  AuditBatchTooLargeError,
  type AuditEvent,
  AuditStreamSchema,
  INTERNAL_READ_PROXY_AUDIT_QUEUE_PREFIX,
  UTS_AUDIT_EVENT_SOURCES,
  UtsAuditEventSourceSchema,
  UtsAuditShardSchema,
  auditDeadLetterQueue,
  auditProducerEventTypePrefix,
  auditProducerSource,
  auditProducerStreamPrefix,
  auditStreamName,
  decodeAuditBatch,
  encodeAuditBatch,
  encodePrevalidatedAuditBatchJson,
  isAuditDeadLetterQueue,
  isAuditQueueName,
  isInternalReadProxyAuditQueueName,
  isValidUtsAuditShardName,
  stsSource,
  stripAuditDeadLetterSuffix,
  utsSource,
} from './audit';
import {
  BUNDLE_DENIED_REASONS,
  BundleEtagSchema,
  BundleResultSchema,
  CALLER_DENIED_REASONS,
  RetryAfterSchema,
  STS_BUNDLE_HTTP_PATH,
  STS_ENVIRONMENTS,
  SecretNameSchema,
  bundleResultHttpStatus,
  callerDeniedHttpStatus,
} from './bundle';
import {
  CI_CALLER_DENIED_REASONS,
  RetryAfterSchema as CiRouteRetryAfterSchema,
  ciIssueResultHttpStatus,
  ciRevokeResultHttpStatus,
} from './ci-route';
import {
  CREDENTIAL_ISSUANCE_ENVIRONMENTS,
  CREDENTIAL_ISSUANCE_QUEUE_PREFIX,
  CREDENTIAL_ISSUANCE_QUEUES,
  CredentialIssuanceRetrySchema,
  credentialIssuanceStream,
} from './credential-issuance';
import { classifyHttpFailure } from './http-transport';
import {
  BotKeyRecordSchema,
  PatRecordSchema,
  RetryAfterSchema as RootRetryAfterSchema,
  SECRET_CRUD_DECISIONS as RootSecretCrudDecisions,
  SECRET_CRUD_CONFIRM_RETURN_PARAMS as RootSecretCrudConfirmReturnParams,
  SHARED_SECRET_FOLDER_PATH as RootSharedSecretFolderPath,
  WorkloadNameSchema as RootWorkloadNameSchema,
  type BotKeyRecord,
  type PatRecord,
} from './index';
import { InternalReadProxyManageResultSchema } from './internal-read-proxy';
import {
  APPROVER_STEP_UP_MAX_AGE_SECONDS,
  SECRET_CRUD_DECISIONS as ServiceNamesSecretCrudDecisions,
  WorkloadNameSchema,
} from './service-names';
import {
  APPROVER_STEP_UP_MAX_AGE_SECONDS as SecretCrudApproverStepUpMaxAgeSeconds,
  SECRET_CHANGE_REQUEST_ACTIVE_STATUSES,
  SECRET_CHANGE_REQUEST_STATUSES,
  SECRET_CRUD_CONFIRM_RETURN_PARAMS,
  SECRET_CRUD_DECISIONS,
  SECRET_CRUD_ROUTE_DEADLINE_MS,
  SECRET_CRUD_ROUTE_TIMEOUT_MS,
  SHARED_SECRET_FOLDER_PATH,
  SecretCrudResultSchema,
  SecretFolderSchema,
  SecretKeySchema,
  isActiveSecretChangeRequestStatus,
} from './secret-crud';
import { MintResultSchema } from './token';
import {
  Base64Url32Schema,
  Base64Url48Schema,
  FEED_HEAD_TYPE,
  FEED_INLINE_LIST_MAX_BYTES,
  FEED_SHARD_COUNT,
  FeedHeadPayloadShape,
  FeedListHashSchema,
  PRIVATE_JWK_MEMBERS,
  isPublicJwk,
  parseIncompleteSignersHeader,
  RevocationListWireShape,
  signerOfTokenKid,
  UTS_FEED_KID_PREFIX,
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER,
  UTS_JWKS_OLDEST_AGE_HEADER,
  UTS_JWKS_OLDEST_READ_AT_HEADER,
  UTS_SIGNER_COUNT,
  UTS_TOKEN_KID_PREFIX,
} from './uts-verification';

function auditEvent(filler: string): AuditEvent {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: 'kilo:sts:production',
    type: 'ai.kilo.sts.bundle.delivered',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: 6003,
      activityId: 2,
      outcome: 'success',
      actor: { kind: 'workload', id: 'o11y' },
      attributes: { filler },
    },
  };
}

function randomFiller(bytes: number): string {
  const random = crypto.getRandomValues(new Uint8Array(bytes));
  let binary = '';
  for (const byte of random) binary += String.fromCharCode(byte);
  return btoa(binary);
}

describe('audit batches', () => {
  it('round-trips a gzipped batch through the queue encoding', async () => {
    const batch = {
      schemaVersion: 1 as const,
      stream: 'sts:production:bundle:o11y',
      fromSeq: 1,
      toSeq: 3,
      events: [auditEvent('a'), auditEvent('b'), auditEvent('c')],
    };
    const encoded = await encodeAuditBatch(batch);
    expect(encoded.byteLength).toBeLessThan(AUDIT_BATCH_MAX_COMPRESSED_BYTES);
    expect(await decodeAuditBatch(encoded)).toEqual(batch);
  });

  it('refuses a batch whose compressed size is above the queue message limit', async () => {
    const batch = {
      schemaVersion: 1 as const,
      stream: 'sts:production:bundle:o11y',
      fromSeq: 1,
      toSeq: 500,
      events: Array.from({ length: 500 }, () => auditEvent(randomFiller(300))),
    };
    await expect(encodeAuditBatch(batch)).rejects.toBeInstanceOf(AuditBatchTooLargeError);
  });

  it('refuses a batch that compresses small but inflates past the decompressed limit', async () => {
    const repetitive = Object.fromEntries(
      Array.from({ length: 60 }, (_unused, index) => [`k${index}`, 'a'.repeat(512)])
    );
    const event = auditEvent('a');
    const batch = {
      schemaVersion: 1 as const,
      stream: 'sts:production:bundle:o11y',
      fromSeq: 1,
      toSeq: 40,
      events: Array.from({ length: 40 }, () => ({
        ...event,
        id: crypto.randomUUID(),
        data: { ...event.data, attributes: repetitive },
      })),
    };
    expect(JSON.stringify(batch).length).toBeGreaterThan(AUDIT_BATCH_MAX_DECOMPRESSED_BYTES);
    const error = await encodeAuditBatch(batch).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AuditBatchTooLargeError);
    if (!(error instanceof AuditBatchTooLargeError)) throw new Error('expected a size error');
    expect(error.compressedBytes).toBeLessThan(AUDIT_BATCH_MAX_COMPRESSED_BYTES);
  });

  it('stops inflating a gzip bomb past the decompressed limit', async () => {
    const zeros = new Uint8Array(4 * AUDIT_BATCH_MAX_DECOMPRESSED_BYTES);
    const source = new ReadableStream<BufferSource>({
      start(controller) {
        controller.enqueue(zeros);
        controller.close();
      },
    });
    const bomb = new Uint8Array(
      await new Response(source.pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
    );
    expect(bomb.byteLength).toBeLessThan(AUDIT_BATCH_MAX_COMPRESSED_BYTES);
    await expect(decodeAuditBatch(bomb)).rejects.toBeInstanceOf(AuditBatchDecompressionLimitError);
  });

  it('references AuditStreamSchema for batch stream validation', async () => {
    expect(AuditBatchSchema.shape.stream).toBe(AuditStreamSchema);
    const invalidStream = 'Bad Stream';
    expect(() =>
      AuditBatchSchema.parse({
        schemaVersion: 1,
        stream: invalidStream,
        fromSeq: 1,
        toSeq: 1,
        events: [auditEvent('a')],
      })
    ).toThrow();
    await expect(
      encodePrevalidatedAuditBatchJson({
        stream: invalidStream,
        fromSeq: 1,
        toSeq: 1,
        rawEventJsons: [JSON.stringify(auditEvent('a'))],
      })
    ).rejects.toThrow();
  });

  it('requires the sequence range to match the event count', () => {
    const result = AuditBatchSchema.safeParse({
      schemaVersion: 1,
      stream: 'sts:production:bundle:o11y',
      fromSeq: 1,
      toSeq: 3,
      events: [auditEvent('a')],
    });
    expect(result.success).toBe(false);
  });

  it('rejects an event that carries an extra field', () => {
    const event = { ...auditEvent('a'), extra: true };
    expect(() =>
      AuditBatchSchema.parse({
        schemaVersion: 1,
        stream: 'sts:production:bundle:o11y',
        fromSeq: 1,
        toSeq: 1,
        events: [event],
      })
    ).toThrow();
  });
});

describe('audit queue contract', () => {
  it('fixes canonical audit queue names and dead-letter helpers', () => {
    expect(AUDIT_QUEUE_PREFIX).toBe('kilo-audit');
    expect(AUDIT_QUEUE_DLQ_SUFFIX).toBe('-dlq');
    expect(INTERNAL_READ_PROXY_AUDIT_QUEUE_PREFIX).toBe('kilo-audit-internal-read-proxy');
    expect(AUDIT_QUEUES).toEqual({
      sts: { production: 'kilo-audit', development: 'kilo-audit-local' },
      uts: { production: 'kilo-audit-uts', development: 'kilo-audit-uts-local' },
      'internal-read-proxy': {
        production: 'kilo-audit-internal-read-proxy',
        development: 'kilo-audit-internal-read-proxy-local',
      },
    });

    expect(auditDeadLetterQueue(AUDIT_QUEUES.sts.production)).toBe('kilo-audit-dlq');
    expect(isAuditDeadLetterQueue('kilo-audit-dlq')).toBe(true);
    expect(isAuditDeadLetterQueue('kilo-audit-local')).toBe(false);
    expect(stripAuditDeadLetterSuffix('kilo-audit-local-dlq')).toBe('kilo-audit-local');
    expect(stripAuditDeadLetterSuffix('kilo-audit-local')).toBe('kilo-audit-local');
    expect(isAuditQueueName('kilo-audit')).toBe(true);
    expect(isAuditQueueName('kilo-audit-uts-local-dlq')).toBe(true);
    expect(isAuditQueueName('kilo-other')).toBe(false);
    expect(isInternalReadProxyAuditQueueName('kilo-audit-internal-read-proxy-local')).toBe(true);
    expect(isInternalReadProxyAuditQueueName('kilo-audit-internal-read-proxy-local-dlq')).toBe(
      true
    );
    expect(isInternalReadProxyAuditQueueName('kilo-audit-local')).toBe(false);
  });

  it('derives credential issuance queues from the audit queue prefix', () => {
    expect(CREDENTIAL_ISSUANCE_QUEUE_PREFIX).toBe('kilo-audit-credential-issuance-');
    expect(CREDENTIAL_ISSUANCE_QUEUES).toEqual({
      production: {
        web: 'kilo-audit-credential-issuance-web',
        uts: 'kilo-audit-credential-issuance-uts',
      },
      development: {
        web: 'kilo-audit-credential-issuance-web-local',
        uts: 'kilo-audit-credential-issuance-uts-local',
      },
    });
    expect(isAuditQueueName(CREDENTIAL_ISSUANCE_QUEUES.development.web)).toBe(true);
  });
});

describe('audit topology contract', () => {
  it('fixes UTS shard bounds and stream names', () => {
    expect(AUDIT_SHARD_COUNT).toBe(8);
    expect(auditStreamName('production', 0)).toBe('uts:production:0');
    expect(auditStreamName('development', 7)).toBe('uts:development:7');
    for (let shard = 0; shard < AUDIT_SHARD_COUNT; shard += 1) {
      expect(UtsAuditShardSchema.safeParse(shard).success).toBe(true);
      expect(isValidUtsAuditShardName(String(shard))).toBe(true);
    }
    expect(UtsAuditShardSchema.safeParse(AUDIT_SHARD_COUNT).success).toBe(false);
    expect(UtsAuditShardSchema.safeParse(-1).success).toBe(false);
    for (const name of ['8', '10', '01', '-1', 'a', '']) {
      expect(isValidUtsAuditShardName(name)).toBe(false);
    }
  });

  it('derives producer streams, sources, and event-type prefixes', () => {
    expect(auditProducerStreamPrefix('uts', 'development')).toBe('uts:development:');
    expect(auditProducerStreamPrefix('sts', 'production')).toBe('sts:production:');
    expect(auditProducerSource('sts', 'development')).toBe('kilo:sts:development');
    expect(stsSource('production')).toBe('kilo:sts:production');
    expect(utsSource('development')).toBe('kilo:uts:development');
    expect(auditProducerEventTypePrefix('sts')).toBe('ai.kilo.sts.');
    expect(auditProducerEventTypePrefix('uts')).toBe('ai.kilo.uts.');
    expect(UTS_AUDIT_EVENT_SOURCES).toEqual(['kilo:uts:development', 'kilo:uts:production']);
    expect(UtsAuditEventSourceSchema.safeParse('kilo:uts:staging').success).toBe(false);
  });

  it('validates the strict archived batch envelope and its hash chain', () => {
    const batch = {
      schemaVersion: 1 as const,
      stream: 'sts:production:bundle:o11y',
      fromSeq: 1,
      toSeq: 1,
      events: [auditEvent('a')],
    };
    const envelope = { batch, prevHash: 'a'.repeat(64), hash: 'b'.repeat(64) };
    const nonHexPrevHash = { ...envelope, prevHash: 'A'.repeat(64) };
    const shortHash = { ...envelope, hash: 'a'.repeat(63) };
    const nonHexHash = { ...envelope, hash: 'g'.repeat(64) };
    const extraField = { ...envelope, extra: true };
    const invalidBatch = { ...envelope, batch: { ...batch, toSeq: 2 } };
    expect(ArchivedBatchSchema.parse(envelope)).toEqual(envelope);
    expect(ArchivedBatchSchema.safeParse(nonHexPrevHash).success).toBe(false);
    expect(ArchivedBatchSchema.safeParse(shortHash).success).toBe(false);
    expect(ArchivedBatchSchema.safeParse(nonHexHash).success).toBe(false);
    expect(ArchivedBatchSchema.safeParse(extraField).success).toBe(false);
    expect(ArchivedBatchSchema.safeParse(invalidBatch).success).toBe(false);
  });

  it('shares the credential issuance retry enum and stream helper', () => {
    expect(CREDENTIAL_ISSUANCE_ENVIRONMENTS).toBe(STS_ENVIRONMENTS);
    expect(CredentialIssuanceRetrySchema.options).toEqual(['initial', 'code_retry']);
    expect(credentialIssuanceStream('development', 'uts')).toBe(
      'credential-issuance:development:uts'
    );
    expect(credentialIssuanceStream('production', 'web')).toBe(
      'credential-issuance:production:web'
    );
  });
});

describe('bundle results', () => {
  const ok = {
    status: 'ok' as const,
    workload: 'o11y',
    environment: 'production' as const,
    etag: `"${'a'.repeat(43)}"`,
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: { O11Y_CF_AE_API_TOKEN: { value: 'value', version: 3 } },
    missing: [],
  };

  it('parses a complete ok bundle and rejects one with an unknown field', () => {
    expect(BundleResultSchema.parse(ok)).toEqual(ok);
    expect(BundleResultSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(BundleResultSchema.safeParse({ ...ok, fetchedAt: 'yesterday' }).success).toBe(false);
  });

  it('maps each result to the HTTP status the caller outside the account sees', () => {
    expect(bundleResultHttpStatus(ok)).toBe(200);
    expect(bundleResultHttpStatus({ status: 'not_modified', ...notModified() })).toBe(304);
    expect(bundleResultHttpStatus({ status: 'denied', reason: 'identity_rejected' })).toBe(401);
    expect(bundleResultHttpStatus({ status: 'denied', reason: 'unknown_workload' })).toBe(403);
    expect(bundleResultHttpStatus({ status: 'denied', reason: 'environment_mismatch' })).toBe(403);
    expect(
      bundleResultHttpStatus({
        status: 'unavailable',
        reason: 'manager_unreachable_no_copy',
        retryAfterSeconds: 60,
      })
    ).toBe(503);
  });

  it('accepts only a quoted base64url ETag of the documented length', () => {
    expect(BundleEtagSchema.safeParse(`"${'abc-_'.repeat(9)}"`).success).toBe(true);
    expect(BundleEtagSchema.safeParse(`${'a'.repeat(43)}`).success).toBe(false);
    expect(BundleEtagSchema.safeParse('""').success).toBe(false);
  });

  it('keeps the HTTP path the route table serves', () => {
    expect(STS_BUNDLE_HTTP_PATH).toBe('/v1/bundle');
  });

  it('re-exports the canonical workload-name schema from the root entrypoint', () => {
    expect(RootWorkloadNameSchema).toBe(WorkloadNameSchema);
    expect(WorkloadNameSchema.safeParse('uts-feed-local').success).toBe(true);
    expect(WorkloadNameSchema.safeParse('Session-Sync').success).toBe(false);
    expect(WorkloadNameSchema.safeParse('a'.repeat(64)).success).toBe(false);
  });

  it('derives every caller denial reason list and schema from CALLER_DENIED_REASONS', () => {
    expect(BUNDLE_DENIED_REASONS).toBe(CALLER_DENIED_REASONS);
    expect(CI_CALLER_DENIED_REASONS).toBe(CALLER_DENIED_REASONS);
    for (const reason of CALLER_DENIED_REASONS) {
      expect(BundleResultSchema.safeParse({ status: 'denied', reason }).success).toBe(true);
    }
    expect(CALLER_DENIED_REASONS).toContain('environment_mismatch');
  });

  it('maps caller-denied reasons to HTTP status through one shared helper', () => {
    expect(callerDeniedHttpStatus('identity_rejected')).toBe(401);
    for (const reason of CALLER_DENIED_REASONS) {
      expect(callerDeniedHttpStatus(reason)).toBe(reason === 'identity_rejected' ? 401 : 403);
    }
    expect(callerDeniedHttpStatus('route_specific_denial')).toBe(403);
    expect(bundleResultHttpStatus({ status: 'denied', reason: 'identity_rejected' })).toBe(
      callerDeniedHttpStatus('identity_rejected')
    );
    expect(ciIssueResultHttpStatus({ status: 'denied', reason: 'route_specific_denial' })).toBe(
      callerDeniedHttpStatus('route_specific_denial')
    );
    expect(ciRevokeResultHttpStatus({ status: 'denied', reason: 'identity_rejected' })).toBe(
      callerDeniedHttpStatus('identity_rejected')
    );
  });
});

describe('retry-after contract', () => {
  it('shares one RetryAfterSchema across all STS contract modules', () => {
    expect(CiRouteRetryAfterSchema).toBe(RetryAfterSchema);
    expect(RootRetryAfterSchema).toBe(RetryAfterSchema);
    const schemas: readonly [
      { safeParse(input: unknown): { success: boolean } },
      Record<string, unknown>,
    ][] = [
      [BundleResultSchema, { status: 'unavailable', reason: 'internal' }],
      [MintResultSchema, { status: 'unavailable' }],
      [InternalReadProxyManageResultSchema, { status: 'unavailable' }],
      [SecretCrudResultSchema, { status: 'unavailable' }],
    ];
    for (const [schema, base] of schemas) {
      for (const retryAfterSeconds of [1, 3600]) {
        expect(schema.safeParse({ ...base, retryAfterSeconds }).success).toBe(true);
      }
      for (const retryAfterSeconds of [0, 3601, 1.5]) {
        expect(schema.safeParse({ ...base, retryAfterSeconds }).success).toBe(false);
      }
    }
  });

  it('applies the same bounds to Retry-After header parsing', () => {
    const failure = (header: string) =>
      classifyHttpFailure(
        new Response(null, { status: 503, headers: { 'Retry-After': header } }),
        'x'
      );
    expect(failure('3600').retryAfterSeconds).toBe(3600);
    expect(failure('3601').retryAfterSeconds).toBeUndefined();
    expect(failure('0').retryAfterSeconds).toBeUndefined();
    expect(failure('1.5').retryAfterSeconds).toBeUndefined();
  });
});

describe('org bot-key lookup record', () => {
  const record: BotKeyRecord = {
    botKeyId: '22222222-2222-4222-8222-222222222222',
    org: '11111111-1111-4111-8111-111111111111',
    audience: 'kilo-gateway',
    scope: 'kilo-gateway:inference',
    validUntil: 1_800_000_000,
  };

  it('accepts a valid record with optional botUserId', () => {
    expect(BotKeyRecordSchema.parse(record)).toEqual(record);
    expect(BotKeyRecordSchema.parse({ ...record, botUserId: null }).botUserId).toBeNull();
    expect(BotKeyRecordSchema.parse({ ...record, botUserId: 'user-1' }).botUserId).toBe('user-1');
  });

  it('rejects malformed audience, scope and validity', () => {
    for (const bad of [
      { ...record, audience: '' },
      { ...record, audience: 'Bad Audience' },
      { ...record, scope: 'kilo-gateway' },
      { ...record, scope: 'kilo-gateway:bad scope' },
      { ...record, validUntil: -1 },
      { ...record, validUntil: 1.5 },
    ]) {
      expect(BotKeyRecordSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('rejects unknown properties', () => {
    expect(BotKeyRecordSchema.safeParse({ ...record, extra: true }).success).toBe(false);
  });
});

describe('PAT lookup record', () => {
  const record: PatRecord = {
    patId: '22222222-2222-4222-8222-222222222222',
    subject: 'user-1',
    audience: 'kilo-gateway',
    scope: 'kilo-gateway:inference',
    org: '11111111-1111-4111-8111-111111111111',
    expiresAt: 1_800_000_000,
  };

  it('accepts legacy single-scope, expanded multi-scope and SSO-proven records', () => {
    expect(PatRecordSchema.parse(record)).toEqual(record);
    const expanded = {
      ...record,
      scopes: ['kilo-gateway:inference', 'cloud-agent-next:sandboxes.v1.use'],
      ssoOrg: 'org_workos_123',
    };
    expect(PatRecordSchema.parse(expanded)).toEqual(expanded);
  });

  it('rejects malformed audience, scope and cross-field records', () => {
    for (const bad of [
      { ...record, audience: '' },
      { ...record, audience: '1gateway' },
      { ...record, audience: 'Bad Audience' },
      { ...record, scope: 'kilo-gateway' },
      { ...record, scope: 'kilo-gateway:bad scope' },
      { ...record, scope: 'other:inference' },
      { ...record, scopes: [] },
      { ...record, scopes: ['other:inference'] },
      { ...record, expiresAt: -1 },
      { ...record, expiresAt: 1.5 },
      { ...record, extra: true },
    ]) {
      expect(PatRecordSchema.safeParse(bad).success).toBe(false);
    }
  });
});

function notModified() {
  return {
    etag: `"${'b'.repeat(43)}"`,
    stale: true,
    fetchedAt: new Date().toISOString(),
  };
}

describe('UTS verification contract', () => {
  const thumbprint = 'A'.repeat(43);

  it('fixes the canonical wire constants', () => {
    expect(UTS_SIGNER_COUNT).toBe(16);
    expect(UTS_TOKEN_KID_PREFIX).toBe('uts-token-');
    expect(UTS_FEED_KID_PREFIX).toBe('uts-feed-');
    expect(UTS_JWKS_OLDEST_AGE_HEADER).toBe('Kilo-Key-Set-Oldest-Age');
    expect(UTS_JWKS_OLDEST_READ_AT_HEADER).toBe('Kilo-Key-Set-Oldest-Read-At');
    expect(UTS_JWKS_INCOMPLETE_SIGNERS_HEADER).toBe('Kilo-Key-Set-Incomplete-Signers');
    expect(FEED_HEAD_TYPE).toBe('kilo-feed-head+jwt');
    expect(FEED_SHARD_COUNT).toBe(16);
    expect(FEED_INLINE_LIST_MAX_BYTES).toBe(512 * 1024);
  });

  it('fixes the canonical revocation feed wire field constraints', () => {
    const hash = 'A'.repeat(43);
    expect(FeedListHashSchema.safeParse(hash).success).toBe(true);
    for (const invalid of ['A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}+`]) {
      expect(FeedListHashSchema.safeParse(invalid).success).toBe(false);
    }
    expect(FeedHeadPayloadShape.iat.safeParse(0).success).toBe(true);
    expect(FeedHeadPayloadShape.iat.safeParse(-1).success).toBe(false);
    expect(FeedHeadPayloadShape.list_hash.safeParse(hash).success).toBe(true);
    expect(FeedHeadPayloadShape.list_hash.safeParse('A'.repeat(42)).success).toBe(false);
    expect(FeedHeadPayloadShape.rev.safeParse(0).success).toBe(true);
    expect(FeedHeadPayloadShape.rev.safeParse(Number.MAX_SAFE_INTEGER + 1).success).toBe(false);
    const shards = Array.from({ length: FEED_SHARD_COUNT }, () => hash);
    expect(FeedHeadPayloadShape.shards.safeParse(shards).success).toBe(true);
    expect(FeedHeadPayloadShape.shards.safeParse(shards.slice(1)).success).toBe(false);
    expect(RevocationListWireShape.revoked_before.safeParse({ u: 0 }).success).toBe(true);
    expect(RevocationListWireShape.revoked_before.safeParse({ '': 0 }).success).toBe(false);
    expect(RevocationListWireShape.revoked_before.safeParse({ u: -1 }).success).toBe(false);
    for (const key of [
      'revoked_sids',
      'revoked_kids',
      'revoked_pat_ids',
      'blocked_accounts',
    ] as const) {
      expect(RevocationListWireShape[key].safeParse(['id']).success).toBe(true);
      expect(RevocationListWireShape[key].safeParse(['']).success).toBe(false);
    }
  });

  it('parses token kids and refuses signers outside the range', () => {
    expect(signerOfTokenKid(`uts-token-07-${thumbprint}`)).toBe(7);
    expect(signerOfTokenKid(`uts-token-15-${thumbprint}`)).toBe(15);
    expect(signerOfTokenKid(`uts-token-16-${thumbprint}`)).toBeNull();
    expect(signerOfTokenKid(`uts-feed-1-${thumbprint}`)).toBeNull();
  });

  it('defines private JWK members once and rejects own or inherited private key material', () => {
    const akp = { kty: 'AKP', alg: 'ML-DSA-87', pub: 'public' };
    expect(isPublicJwk(akp)).toBe(true);
    expect(isPublicJwk({ ...akp, priv: 'secret' })).toBe(false);
    expect(PRIVATE_JWK_MEMBERS).toEqual(['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'oth', 'priv']);
    for (const member of PRIVATE_JWK_MEMBERS) {
      expect(isPublicJwk({ [member]: 'secret' })).toBe(false);
      expect(isPublicJwk(Object.create({ [member]: 'secret' }) as object)).toBe(false);
    }
    expect(isPublicJwk({ kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43) })).toBe(true);
    expect(Base64Url32Schema.safeParse('A'.repeat(43)).success).toBe(true);
    expect(Base64Url32Schema.safeParse('A'.repeat(42)).success).toBe(false);
    expect(Base64Url48Schema.safeParse('A'.repeat(64)).success).toBe(true);
    expect(Base64Url48Schema.safeParse('A'.repeat(63)).success).toBe(false);
  });

  it('parses incomplete-signers headers and refuses malformed values', () => {
    expect(parseIncompleteSignersHeader(new Headers())).toBeNull();
    expect(
      parseIncompleteSignersHeader(new Headers({ [UTS_JWKS_INCOMPLETE_SIGNERS_HEADER]: '7, 3, 7' }))
    ).toEqual([3, 7]);
    for (const malformed of ['', '16', '1,x', '-1', '1.5']) {
      expect(() =>
        parseIncompleteSignersHeader(
          new Headers({ [UTS_JWKS_INCOMPLETE_SIGNERS_HEADER]: malformed })
        )
      ).toThrow('malformed incomplete-signers header');
    }
  });
});

describe('secret CRUD lifecycle contract', () => {
  it('derives the active status subset from the canonical lifecycle enum', () => {
    expect(SECRET_CHANGE_REQUEST_ACTIVE_STATUSES).toEqual([
      'pending_approvals',
      'approved_awaiting_write',
      'executing',
    ]);
    expect(
      SECRET_CHANGE_REQUEST_ACTIVE_STATUSES.every(status =>
        SECRET_CHANGE_REQUEST_STATUSES.includes(status)
      )
    ).toBe(true);
  });

  it('re-exports the approver step-up window from service-names by identity', () => {
    expect(SecretCrudApproverStepUpMaxAgeSeconds).toBe(APPROVER_STEP_UP_MAX_AGE_SECONDS);
    expect(APPROVER_STEP_UP_MAX_AGE_SECONDS).toBe(600);
  });

  it('re-exports the secret CRUD decisions and return params from the root entrypoint', () => {
    expect(SECRET_CRUD_DECISIONS).toBe(ServiceNamesSecretCrudDecisions);
    expect(RootSecretCrudDecisions).toBe(SECRET_CRUD_DECISIONS);
    expect([...SECRET_CRUD_DECISIONS]).toEqual(['approve', 'reject']);
    expect(RootSecretCrudConfirmReturnParams).toBe(SECRET_CRUD_CONFIRM_RETURN_PARAMS);
    expect(SECRET_CRUD_CONFIRM_RETURN_PARAMS).toEqual({
      confirmCode: 'confirm_code',
      requestId: 'request_id',
      decision: 'decision',
    });
  });

  it('aliases SecretKeySchema to the canonical SecretNameSchema by identity', () => {
    expect(SecretKeySchema).toBe(SecretNameSchema);
    for (const valid of ['A', 'API_KEY', `${'A'.repeat(128)}`]) {
      expect(SecretKeySchema.safeParse(valid).success).toBe(true);
    }
    for (const invalid of ['', 'api_key', '1KEY', `A${'A'.repeat(128)}`]) {
      expect(SecretKeySchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('exports the canonical shared secret folder path and aligns the folder schema', () => {
    expect(SHARED_SECRET_FOLDER_PATH).toBe('/shared');
    expect(RootSharedSecretFolderPath).toBe(SHARED_SECRET_FOLDER_PATH);
    expect(SecretFolderSchema.safeParse(SHARED_SECRET_FOLDER_PATH).success).toBe(true);
    expect(SecretFolderSchema.safeParse(`${SHARED_SECRET_FOLDER_PATH}/x`).success).toBe(false);
  });

  it('validates canonical secret folders using the shared workload-name pattern', () => {
    for (const valid of ['/shared', `/workloads/${'a'.repeat(63)}`, '/ci/api-worker']) {
      expect(SecretFolderSchema.safeParse(valid).success).toBe(true);
    }
    for (const invalid of [
      '/',
      '/shared/x',
      '/workloads/',
      `/workloads/${'a'.repeat(64)}`,
      '/workloads/-bad',
      '/ci/Upper',
    ]) {
      expect(SecretFolderSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('classifies every lifecycle status as active or history through the shared predicate', () => {
    const expectedActive = new Set(['pending_approvals', 'approved_awaiting_write', 'executing']);
    for (const status of SECRET_CHANGE_REQUEST_STATUSES) {
      expect(isActiveSecretChangeRequestStatus(status)).toBe(expectedActive.has(status));
      expect(isActiveSecretChangeRequestStatus(status)).toBe(
        SECRET_CHANGE_REQUEST_ACTIVE_STATUSES.includes(status)
      );
    }
  });

  it('pins shared route timeout budgets and keeps caller allowances above STS deadlines', () => {
    expect(SECRET_CRUD_ROUTE_TIMEOUT_MS).toEqual({
      default: 20_000,
      executeWrite: 25_000,
      executeDelete: 35_000,
      listMetadataDeadline: 15_000,
      executeWritePreMutation: 13_000,
      executeDeletePreMutation: 23_000,
    });
    expect(SECRET_CRUD_ROUTE_DEADLINE_MS).toEqual({
      executeWrite: 23_250,
      executeDelete: 33_250,
      listMetadata: 15_000,
    });
    expect(SECRET_CRUD_ROUTE_TIMEOUT_MS.default).toBeGreaterThan(
      SECRET_CRUD_ROUTE_DEADLINE_MS.listMetadata
    );
    expect(SECRET_CRUD_ROUTE_TIMEOUT_MS.executeWrite).toBeGreaterThan(
      SECRET_CRUD_ROUTE_DEADLINE_MS.executeWrite
    );
    expect(SECRET_CRUD_ROUTE_TIMEOUT_MS.executeDelete).toBeGreaterThan(
      SECRET_CRUD_ROUTE_DEADLINE_MS.executeDelete
    );
  });
});
