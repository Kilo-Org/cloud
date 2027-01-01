import { describe, expect, it } from 'vitest';
import type { AuditEvent } from './audit';
import { OCSF_API_ACTIVITY, OCSF_CLASS } from './audit';
import {
  INTERNAL_READ_PROXY_AUDIT_ERROR_CODE_PATTERN,
  INTERNAL_READ_PROXY_AUDIT_EVENT_TYPES,
  INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX,
  INTERNAL_READ_PROXY_AUDIT_SOURCE_PREFIX,
  INTERNAL_READ_PROXY_AUDIT_STREAMS,
  INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX,
  INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN,
  INTERNAL_READ_PROXY_DB_MAX_ROWS,
  INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS,
  INTERNAL_READ_PROXY_KNOWN_SERVICES,
  INTERNAL_READ_PROXY_MINT_ACTION,
  INTERNAL_READ_PROXY_QUERY_AUDIT_SHARD_COUNT,
  INTERNAL_READ_PROXY_QUERY_AUDIT_SHARDS,
  INTERNAL_READ_PROXY_TOKEN_PATTERN,
  INTERNAL_READ_PROXY_TOKEN_PREFIX,
  INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES,
  InternalReadProxyAuditErrorCodeSchema,
  InternalReadProxyDbQueryRequestSchema,
  InternalReadProxyDbQueryResultSchema,
  InternalReadProxyMintBindingTargetSchema,
  InternalReadProxyMintDecisionBindingSchema,
  InternalReadProxyMintRequestSchema,
  InternalReadProxyServiceErrorSchema,
  InternalReadProxyTokenNameSchema,
  hashInternalReadProxyMintParams,
  internalReadProxyAuditSource,
  internalReadProxyMintBindingTarget,
  isInternalReadProxyAuditEvent,
  isInternalReadProxyServiceEnabled,
  isValidInternalReadProxyStreamRest,
  serviceResultHttpStatus,
} from './internal-read-proxy';
import { INTERNAL_READ_PROXY_MINT_ACTION as SERVICE_NAME_MINT_ACTION } from './service-names';
import {
  INTERNAL_READ_PROXY_R2_BUCKETS,
  MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS,
  MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS_JSON_BYTES,
  MAX_INTERNAL_READ_PROXY_R2_PREFIXES_PER_BUCKET,
  containsForbiddenSecretValue,
  internalReadProxyR2GrantSpecsJsonBytes,
} from './internal-read-proxy-r2-buckets';
import {
  INTERNAL_READ_PROXY_JWT_PREFIX,
  INTERNAL_READ_PROXY_POSTGRES_URL_PREFIX_SOURCE,
  INTERNAL_READ_PROXY_PROVIDER_KEY_PATTERNS,
  INTERNAL_READ_PROXY_SENTRY_DSN_PATTERN_SOURCE,
} from './internal-read-proxy-secret-patterns';

function sampleEvent(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    specversion: '1.0',
    id: '11111111-1111-4111-8111-111111111111',
    source: 'kilo:internal-read-proxy:production',
    type: 'ai.kilo.internal_read_proxy.query.executed',
    time: '2026-12-10T00:00:00.000Z',
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.read,
      outcome: 'success',
      actor: { kind: 'user', id: 'user-1' },
      attributes: {
        service: 'db',
        tokenId: '22222222-2222-4222-8222-222222222222',
        sqlSha256: 'a'.repeat(64),
        sqlLength: 42,
        sqlPreview: 'SELECT id FROM organizations LIMIT $1',
        durationMs: 12,
        rowCount: 1,
        truncated: false,
        bytesOut: 120,
      },
    },
    ...overrides,
  };
}

function eventWith(
  type: AuditEvent['type'],
  attributes: AuditEvent['data']['attributes']
): AuditEvent {
  const base = sampleEvent({ type });
  return { ...base, data: { ...base.data, attributes } };
}

const AXIOM_REQUEST_ATTRS = {
  service: 'axiom',
  tokenId: '22222222-2222-4222-8222-222222222222',
  operation: 'apl',
  requestSha256: 'b'.repeat(64),
  requestLength: 80,
  requestPreview: "['kilo-gateway'] | where status == ? | take ?",
  target: 'kilo-gateway',
};

describe('internal-read-proxy contracts', () => {
  it('derives provider key and URL patterns from the shared credential sources', () => {
    const jwtPrefix = ['ey', 'J'].join('');
    expect(INTERNAL_READ_PROXY_JWT_PREFIX).toBe(jwtPrefix);
    expect(INTERNAL_READ_PROXY_POSTGRES_URL_PREFIX_SOURCE).toBe(
      ['postgres', '(?:ql)?:', '\\/', '\\/'].join('')
    );
    expect(INTERNAL_READ_PROXY_SENTRY_DSN_PATTERN_SOURCE).toBe(
      ['https?:\\/\\/[0-9a-f]+', '@[^/\\s]+\\/\\d+'].join('')
    );
    expect(INTERNAL_READ_PROXY_PROVIDER_KEY_PATTERNS).toEqual({
      openai: {
        prefix: ['sk', '-'].join(''),
        source: ['sk', '-[A-Za-z0-9_-]{16,}'].join(''),
      },
      githubClassic: {
        prefix: ['ghp', '_'].join(''),
        source: ['ghp', '_[A-Za-z0-9]{20,}'].join(''),
      },
      githubFineGrained: {
        prefix: ['github', '_pat_'].join(''),
        source: ['github', '_pat_[A-Za-z0-9_]{20,}'].join(''),
      },
    });
    for (const { prefix, source } of Object.values(INTERNAL_READ_PROXY_PROVIDER_KEY_PATTERNS)) {
      expect(source.startsWith(prefix)).toBe(true);
    }
    expect(INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN.source).toBe(
      [
        INTERNAL_READ_PROXY_TOKEN_PREFIX,
        ['kilo', '_pat_'].join(''),
        ['kilo', '_bot_'].join(''),
        INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES.join('|'),
        INTERNAL_READ_PROXY_POSTGRES_URL_PREFIX_SOURCE,
        INTERNAL_READ_PROXY_SENTRY_DSN_PATTERN_SOURCE,
      ].join('|')
    );
    expect(INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN.flags).toBe('i');
  });

  it('preserves exact-value credential lookbehinds and JWT segment floors', () => {
    const jwtPrefix = ['ey', 'J'].join('');
    const jwt = (headerLength: number, payloadLength: number, lead = ''): string =>
      `${lead}${jwtPrefix}${'a'.repeat(headerLength)}.${'b'.repeat(payloadLength)}.`;
    for (const allowed of [
      ['task', '-0123456789abcdef'].join(''),
      ['ask', '-0123456789abcdef'].join(''),
      ['x', 'ghp', '_', 'a'.repeat(20)].join(''),
      ['x', 'github', '_pat_', 'a'.repeat(20)].join(''),
      'surveyj.users.id',
      jwt(4, 4, 'a'),
      jwt(3, 4),
      jwt(4, 3),
    ]) {
      expect(containsForbiddenSecretValue(allowed)).toBe(false);
    }
    for (const forbidden of [
      ['1', 'sk', '-', 'a'.repeat(16)].join(''),
      ['ghp', '_', 'a'.repeat(20)].join(''),
      ['github', '_pat_', 'a'.repeat(20)].join(''),
      jwt(4, 4, '_'),
      jwt(4, 4),
    ]) {
      expect(containsForbiddenSecretValue(forbidden)).toBe(true);
    }
  });

  it('derives credential-prefix guards from the shared prefix list', () => {
    expect(INTERNAL_READ_PROXY_TOKEN_PREFIX).toBe('kilo_irp_');
    expect(INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES).toEqual([
      'xaat-',
      'xapt-',
      'sntry[su]_',
      'phx_',
    ]);
    for (const leaked of [
      'kilo_irp_db_secret',
      'xaat-0123456789abcdef',
      'xapt-0123456789abcdef',
      'sntrys_eyJpYXQiOjE3MDAwMDAwMDB9',
      'sntryu_0123456789abcdef',
      'phx_0123456789abcdef',
    ]) {
      expect(INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN.test(leaked)).toBe(true);
    }
  });

  it('validates token format and mint defaults', () => {
    expect(INTERNAL_READ_PROXY_TOKEN_PATTERN.test(`kilo_irp_db_${'A'.repeat(43)}`)).toBe(true);
    expect(INTERNAL_READ_PROXY_TOKEN_PATTERN.test(`kilo_irp_db_${'A'.repeat(42)}`)).toBe(false);
    expect(INTERNAL_READ_PROXY_TOKEN_PATTERN.test(`kilo_pat_${'A'.repeat(43)}`)).toBe(false);
    const tokenOf = (service: string) => `kilo_irp_${service}_${'A'.repeat(43)}`;
    for (const service of INTERNAL_READ_PROXY_KNOWN_SERVICES) {
      expect(INTERNAL_READ_PROXY_TOKEN_PATTERN.test(tokenOf(service))).toBe(true);
    }
    expect(INTERNAL_READ_PROXY_TOKEN_PATTERN.test(tokenOf('posthog'))).toBe(true);
    expect(INTERNAL_READ_PROXY_TOKEN_PATTERN.test(tokenOf('datadog'))).toBe(false);

    expect(
      InternalReadProxyMintRequestSchema.safeParse({
        service: 'axiom',
        name: 'Axiom laptop',
        permissionGeneration: 1,
      }).success
    ).toBe(true);
    expect(isInternalReadProxyServiceEnabled('db')).toBe(true);
    expect(isInternalReadProxyServiceEnabled('axiom')).toBe(true);
    expect(
      InternalReadProxyMintRequestSchema.safeParse({
        service: 'datadog',
        name: 'Unknown',
        permissionGeneration: 1,
      }).success
    ).toBe(false);

    const parsed = InternalReadProxyMintRequestSchema.parse({
      service: 'db',
      name: 'Debug laptop',
      permissionGeneration: 1,
    });
    expect(parsed.ttlDays).toBe(7);

    expect(
      InternalReadProxyMintRequestSchema.safeParse({
        service: 'db',
        name: 'Too long',
        ttlDays: 90,
        permissionGeneration: 1,
      }).success
    ).toBe(false);
  });

  it('validates InternalReadProxyTokenNameSchema bounds and control characters', () => {
    expect(InternalReadProxyTokenNameSchema.parse('Axiom laptop')).toBe('Axiom laptop');
    expect(InternalReadProxyTokenNameSchema.parse('a'.repeat(100))).toBe('a'.repeat(100));
    expect(InternalReadProxyTokenNameSchema.parse('  trimmed name  ')).toBe('trimmed name');
    for (const name of [
      '',
      '   ',
      'a'.repeat(101),
      'bad\nname',
      'bad\u001fname',
      'bad\u007fname',
    ]) {
      expect(InternalReadProxyTokenNameSchema.safeParse(name).success).toBe(false);
    }
  });

  it('keeps caller_all token.revoked audit events valid', () => {
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.token.revoked', {
          service: 'db',
          tokenId: '22222222-2222-4222-8222-222222222222',
          revokedCount: 3,
          reason: 'caller_all',
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.token.revoked', {
          service: 'db',
          reason: 'caller_all',
        })
      )
    ).toBe(true);
  });

  it('validates token.issued grant specs against AuditEvent bounds and allowedBuckets', () => {
    const issued = (attributes: AuditEvent['data']['attributes']) =>
      eventWith('ai.kilo.internal_read_proxy.token.issued', {
        service: 'r2',
        tokenId: '22222222-2222-4222-8222-222222222222',
        ttlDays: 7,
        permissionGeneration: 1,
        expiresAt: '2026-12-17T00:00:00.000Z',
        ...attributes,
      });
    const buckets: AuditEvent['data']['attributes'] = { allowedBuckets: ['kilocode-sessions'] };
    expect(
      isInternalReadProxyAuditEvent(
        issued({
          ...buckets,
          allowedGrantSpecs: ['kilocode-sessions:sessions/org-1/', 'kilocode-sessions:'],
        })
      )
    ).toBe(true);
    // A spec naming a bucket outside allowedBuckets (or with an invalid prefix) is refused.
    for (const spec of [
      'cloud-agent-runtime:sessions/',
      'kilocode-sessions:ab',
      'kilocode-sessions',
      ':sessions/',
      'unknown-bucket:sessions/',
    ]) {
      expect(isInternalReadProxyAuditEvent(issued({ ...buckets, allowedGrantSpecs: [spec] }))).toBe(
        false
      );
    }
    // AuditEvent string attributes cap each string at 256 chars: the longest bucket plus a
    // maximum-length prefix fits exactly, one char more does not.
    const maxSpec = `cloud-agent-workspace-artifacts:${'a'.repeat(223)}/`;
    expect(maxSpec).toHaveLength(256);
    expect(
      isInternalReadProxyAuditEvent(
        issued({
          allowedBuckets: ['cloud-agent-workspace-artifacts'],
          allowedGrantSpecs: [maxSpec],
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        issued({
          ...buckets,
          allowedGrantSpecs: [`kilocode-sessions:${'a'.repeat(240)}/`],
        })
      )
    ).toBe(false);
    // The grant-spec array is capped so a worst-case event fits the audit
    // outbox's 50,000-byte synchronous limit (see the worst-case test below).
    const atCap = Array.from(
      { length: MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS },
      (_, index) => `kilocode-sessions:p${index}/`
    );
    expect(isInternalReadProxyAuditEvent(issued({ ...buckets, allowedGrantSpecs: atCap }))).toBe(
      true
    );
    expect(
      isInternalReadProxyAuditEvent(
        issued({ ...buckets, allowedGrantSpecs: [...atCap, 'kilocode-sessions:extra/'] })
      )
    ).toBe(false);
  });

  it('keeps a worst-case max-size R2 grant mint token.issued event well under 50,000 bytes', () => {
    const buckets = Object.keys(INTERNAL_READ_PROXY_R2_BUCKETS);
    // Every bucket, the maximum prefixes per bucket, each prefix at the 224-char cap.
    const maxPrefix = (index: number) => `${'a'.repeat(219)}${String(index).padStart(4, '0')}/`;
    const allowedGrants = buckets.map(bucket => ({
      bucket,
      prefixes: Array.from({ length: MAX_INTERNAL_READ_PROXY_R2_PREFIXES_PER_BUCKET }, (_, index) =>
        maxPrefix(index)
      ),
    }));
    const mint = InternalReadProxyMintRequestSchema.parse({
      name: 'R2 CLI',
      permissionGeneration: 1,
      service: 'r2',
      allowedGrants,
    });
    expect(mint.allowedGrants).toHaveLength(buckets.length);

    const allowedGrantSpecs = (mint.allowedGrants ?? []).flatMap(grant =>
      grant.prefixes.map(prefix => `${grant.bucket}:${prefix}`)
    );
    expect(allowedGrantSpecs).toHaveLength(MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS);
    const event = eventWith('ai.kilo.internal_read_proxy.token.issued', {
      service: 'r2',
      tokenId: '22222222-2222-4222-8222-222222222222',
      ttlDays: 7,
      permissionGeneration: 1,
      expiresAt: '2026-12-17T00:00:00.000Z',
      allowedBuckets: buckets,
      allowedGrantSpecs,
    });
    expect(isInternalReadProxyAuditEvent(event)).toBe(true);
    // `MAX_SYNC_EVENT_BYTES` in services/internal-read-proxy/src/audit-outbox.ts.
    expect(new TextEncoder().encode(JSON.stringify(event)).byteLength).toBeLessThan(50_000);
  });

  it('rejects oversized multibyte/quote-heavy grant sets at mint-schema parse, mints under-bound unicode grants', () => {
    const buckets = Object.keys(INTERNAL_READ_PROXY_R2_BUCKETS);
    const mintWith = (allowedGrants: unknown) =>
      InternalReadProxyMintRequestSchema.safeParse({
        name: 'R2 CLI',
        permissionGeneration: 1,
        service: 'r2',
        allowedGrants,
      });
    const issuedWith = (allowedBuckets: string[], allowedGrantSpecs: string[]) =>
      eventWith('ai.kilo.internal_read_proxy.token.issued', {
        service: 'r2',
        tokenId: '22222222-2222-4222-8222-222222222222',
        ttlDays: 7,
        permissionGeneration: 1,
        expiresAt: '2026-12-17T00:00:00.000Z',
        allowedBuckets,
        allowedGrantSpecs,
      });
    // 112 max-length prefixes whose chars each blow past one JSON byte: `€` is 3
    // UTF-8 bytes, `"` doubles under JSON escaping. Both stay inside every char
    // cap yet serialize past the byte cap, so the mint schema must refuse them
    // (the `invalid_request` boundary) instead of the ledger failing the
    // token.issued audit append mid-transaction.
    for (const filler of ['€', '"']) {
      const prefixesOf = () =>
        Array.from(
          { length: MAX_INTERNAL_READ_PROXY_R2_PREFIXES_PER_BUCKET },
          (_, index) => `${filler.repeat(219)}${String(index).padStart(4, '0')}/`
        );
      const allowedGrants = buckets.map(bucket => ({ bucket, prefixes: prefixesOf() }));
      const specs = allowedGrants.flatMap(grant =>
        grant.prefixes.map(prefix => `${grant.bucket}:${prefix}`)
      );
      expect(specs).toHaveLength(MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS);
      expect(internalReadProxyR2GrantSpecsJsonBytes(specs)).toBeGreaterThan(
        MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS_JSON_BYTES
      );
      expect(mintWith(allowedGrants).success).toBe(false);
      expect(isInternalReadProxyAuditEvent(issuedWith(buckets, specs))).toBe(false);
    }

    // The same 3-byte prefixes at a count whose serialized specs stay under the
    // byte cap mint cleanly and yield a valid token.issued event < 50,000 bytes.
    const unicodeBuckets = buckets.slice(0, 2);
    const unicodeGrants = unicodeBuckets.map(bucket => ({
      bucket,
      prefixes: Array.from(
        { length: MAX_INTERNAL_READ_PROXY_R2_PREFIXES_PER_BUCKET },
        (_, index) => `${'€'.repeat(219)}${String(index).padStart(4, '0')}/`
      ),
    }));
    const unicodeMint = mintWith(unicodeGrants);
    expect(unicodeMint.success).toBe(true);
    if (!unicodeMint.success) throw new Error('expected unicode grants to mint');
    const unicodeSpecs = (unicodeMint.data.allowedGrants ?? []).flatMap(grant =>
      grant.prefixes.map(prefix => `${grant.bucket}:${prefix}`)
    );
    expect(internalReadProxyR2GrantSpecsJsonBytes(unicodeSpecs)).toBeLessThanOrEqual(
      MAX_INTERNAL_READ_PROXY_R2_GRANT_SPECS_JSON_BYTES
    );
    const unicodeEvent = issuedWith(unicodeBuckets, unicodeSpecs);
    expect(isInternalReadProxyAuditEvent(unicodeEvent)).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(unicodeEvent)).byteLength).toBeLessThan(50_000);
  });

  it('rejects credential-like R2 prefixes at mint-schema parse', () => {
    // Each prefix is shape-valid but its `<bucket>:<prefix>` spec trips the audit
    // allowlist's secret patterns, so it must fail at the boundary — never inside
    // the ledger transaction as an unavailable-ledger failure.
    for (const prefix of [
      `sk-${'a'.repeat(16)}/`,
      `kilo_irp_${'a'.repeat(16)}/`,
      `ghp_${'a'.repeat(20)}/`,
    ]) {
      expect(
        InternalReadProxyMintRequestSchema.safeParse({
          name: 'R2 CLI',
          permissionGeneration: 1,
          service: 'r2',
          allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: [prefix] }],
        }).success
      ).toBe(false);
    }
  });

  it('rejects token.issued grant specs that omit an allowed bucket', () => {
    const issued = (attributes: AuditEvent['data']['attributes']) =>
      eventWith('ai.kilo.internal_read_proxy.token.issued', {
        service: 'r2',
        tokenId: '22222222-2222-4222-8222-222222222222',
        ttlDays: 7,
        permissionGeneration: 1,
        expiresAt: '2026-12-17T00:00:00.000Z',
        ...attributes,
      });
    const allowedBuckets = ['kilocode-sessions', 'cloud-agent-runtime'];
    // Specs naming only one of the two allowed buckets omit the other: rejected.
    expect(
      isInternalReadProxyAuditEvent(
        issued({ allowedBuckets, allowedGrantSpecs: ['kilocode-sessions:sessions/'] })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        issued({
          allowedBuckets,
          allowedGrantSpecs: ['kilocode-sessions:sessions/', 'cloud-agent-runtime:releases/'],
        })
      )
    ).toBe(true);
  });

  it('bounds DB query timeout and row limits', () => {
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        sql: 'SELECT 1',
        timeoutMs: INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        sql: 'SELECT 1',
        maxRows: INTERNAL_READ_PROXY_DB_MAX_ROWS + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        sql: 'SELECT 1',
        params: ['ok', 42, true, null],
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyDbQueryResultSchema.safeParse({
        status: 'ok',
        columns: [{ name: 'n', dataTypeId: 23 }],
        rows: [[1]],
        rowCount: 2,
        truncated: false,
        durationMs: 5,
      }).success
    ).toBe(false);
  });

  it('derives audit streams, sources, and event types from canonical prefixes', () => {
    expect(INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX).toBe('internal-read-proxy:');
    expect(INTERNAL_READ_PROXY_AUDIT_SOURCE_PREFIX).toBe('kilo:internal-read-proxy:');
    expect(INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX).toBe('ai.kilo.internal_read_proxy.');
    for (const environment of ['production', 'development'] as const) {
      expect(internalReadProxyAuditSource(environment)).toBe(
        `${INTERNAL_READ_PROXY_AUDIT_SOURCE_PREFIX}${environment}`
      );
      expect(
        INTERNAL_READ_PROXY_AUDIT_STREAMS.query(environment, 0).startsWith(
          INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX
        )
      ).toBe(true);
    }
    for (const service of INTERNAL_READ_PROXY_KNOWN_SERVICES) {
      expect(
        INTERNAL_READ_PROXY_AUDIT_STREAMS.ledger('production', service).startsWith(
          INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX
        )
      ).toBe(true);
    }
    for (const type of INTERNAL_READ_PROXY_AUDIT_EVENT_TYPES) {
      expect(type.startsWith(INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX)).toBe(true);
    }
  });

  it('validates proxy streams and rejects forbidden audit attributes', () => {
    expect(INTERNAL_READ_PROXY_QUERY_AUDIT_SHARDS).toEqual([0, 1, 2, 3]);
    expect(INTERNAL_READ_PROXY_QUERY_AUDIT_SHARD_COUNT).toBe(4);
    expect(isValidInternalReadProxyStreamRest('ledger:db')).toBe(true);
    for (const shard of INTERNAL_READ_PROXY_QUERY_AUDIT_SHARDS) {
      expect(isValidInternalReadProxyStreamRest(`query:${shard}`)).toBe(true);
    }
    expect(isValidInternalReadProxyStreamRest('query:')).toBe(false);
    expect(isValidInternalReadProxyStreamRest('query:4')).toBe(false);
    expect(isValidInternalReadProxyStreamRest('query:03')).toBe(false);
    for (const service of ['axiom', 'sentry', 'r2', 'analytics-engine', 'pylon', 'perf-profile']) {
      expect(isValidInternalReadProxyStreamRest(`ledger:${service}`)).toBe(true);
    }
    expect(isValidInternalReadProxyStreamRest('ledger:posthog')).toBe(true);
    expect(isValidInternalReadProxyStreamRest('ledger:datadog')).toBe(false);
    expect(isValidInternalReadProxyStreamRest('ledger:db:extra')).toBe(false);
    expect(INTERNAL_READ_PROXY_AUDIT_STREAMS.ledger('production', 'analytics-engine')).toBe(
      'internal-read-proxy:production:ledger:analytics-engine'
    );
    expect(INTERNAL_READ_PROXY_AUDIT_STREAMS.ledger('production', 'db')).toBe(
      'internal-read-proxy:production:ledger:db'
    );
    expect(INTERNAL_READ_PROXY_AUDIT_STREAMS.query('development', 2)).toBe(
      'internal-read-proxy:development:query:2'
    );
    expect(isInternalReadProxyAuditEvent(sampleEvent())).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: { ...sampleEvent().data, outcomeDetail: 'kilo_irp_db_leaked' },
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            actor: { kind: 'user', id: 'kilo_irp_db_leaked_in_actor' },
          },
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            attributes: {
              ...sampleEvent().data.attributes,
              sqlPreview: 'SELECT kilo_irp_db_secret',
            },
          },
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            attributes: {
              ...sampleEvent().data.attributes,
              extraKey: 'not-allowed',
            },
          },
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(sampleEvent({ type: 'ai.kilo.sts.bundle.delivered' }))
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            attributes: { service: 'db', token: 'kilo_irp_db_secret' },
          },
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            attributes: { service: 'db', sql: 'SELECT email FROM kilocode_users' },
          },
        })
      )
    ).toBe(false);
  });

  it('accepts non-db audit events with request metadata', () => {
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', AXIOM_REQUEST_ATTRS)
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.executed', {
          ...AXIOM_REQUEST_ATTRS,
          resultStatus: 'ok',
          durationMs: 40,
          rowCount: 12,
          truncated: false,
          bytesOut: 2048,
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.failed', {
          ...AXIOM_REQUEST_ATTRS,
          service: 'r2',
          operation: 'get',
          target: 'kilo-audit-archive',
          resultStatus: 'not_found',
          bytesOut: 24,
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.denied', {
          service: 'sentry',
          tokenId: '22222222-2222-4222-8222-222222222222',
          operation: 'issue.events',
          reason: 'revoked_session',
        })
      )
    ).toBe(true);
    for (const service of [
      'axiom',
      'sentry',
      'r2',
      'analytics-engine',
      'pylon',
      'posthog',
      'perf-profile',
    ]) {
      expect(
        isInternalReadProxyAuditEvent(
          eventWith('ai.kilo.internal_read_proxy.token.issued', {
            service,
            tokenId: '22222222-2222-4222-8222-222222222222',
            ttlDays: 7,
            permissionGeneration: 1,
            expiresAt: '2026-12-17T00:00:00.000Z',
            ...(service === 'r2' ? { allowedBuckets: ['cloud-agent-runtime'] } : {}),
          })
        )
      ).toBe(true);
    }
    // A non-db event must not carry db-only `sql*` attributes, nor omit its request hash.
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', {
          ...AXIOM_REQUEST_ATTRS,
          sqlPreview: 'SELECT 1',
        })
      )
    ).toBe(false);
    const withoutHash = Object.fromEntries(
      Object.entries(AXIOM_REQUEST_ATTRS).filter(([key]) => key !== 'requestSha256')
    );
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', withoutHash)
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', {
          ...AXIOM_REQUEST_ATTRS,
          target: 'Not A Slug!',
        })
      )
    ).toBe(false);
  });

  it('accepts sentry release.get and workload-actor audit events, and rejects axiom release.get', () => {
    const sentryAttrs = {
      ...AXIOM_REQUEST_ATTRS,
      service: 'sentry',
      operation: 'release.get',
      target: 'org',
    };
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', sentryAttrs)
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.executed', {
          ...sentryAttrs,
          resultStatus: 'ok',
          durationMs: 40,
          bytesOut: 2048,
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', {
          ...sentryAttrs,
          service: 'axiom',
        })
      )
    ).toBe(false);
    const workloadEvent = eventWith('ai.kilo.internal_read_proxy.query.executed', {
      ...sentryAttrs,
      resultStatus: 'ok',
      durationMs: 40,
      bytesOut: 2048,
    });
    workloadEvent.data.actor = { kind: 'workload', id: 'kwf-janitor-sentry' };
    expect(isInternalReadProxyAuditEvent(workloadEvent)).toBe(true);
    expect(isInternalReadProxyAuditEvent(sampleEvent())).toBe(true);
  });

  it('accepts bounded errorCode on query.failed events and rejects unbounded or secret values', () => {
    const dbFailed = (errorCode?: string): AuditEvent['data']['attributes'] => {
      const attrs: AuditEvent['data']['attributes'] = {
        service: 'db',
        tokenId: '22222222-2222-4222-8222-222222222222',
        operation: 'query',
        sqlSha256: 'a'.repeat(64),
        sqlLength: 8,
        sqlPreview: 'SELECT 1',
        resultStatus: 'query_error',
        bytesOut: 42,
      };
      if (errorCode !== undefined) attrs.errorCode = errorCode;
      return attrs;
    };
    const upstreamFailed = (errorCode?: string): AuditEvent['data']['attributes'] => {
      const attrs: AuditEvent['data']['attributes'] = {
        ...AXIOM_REQUEST_ATTRS,
        resultStatus: 'query_error',
        bytesOut: 24,
      };
      if (errorCode !== undefined) attrs.errorCode = errorCode;
      return attrs;
    };

    expect(INTERNAL_READ_PROXY_AUDIT_ERROR_CODE_PATTERN.test('57014')).toBe(true);
    expect(InternalReadProxyAuditErrorCodeSchema.safeParse('ROW_TOO_LARGE').success).toBe(true);
    for (const errorCode of ['57014', '55P03', 'ROW_TOO_LARGE', 'DB_UNAVAILABLE', 'TypeError']) {
      expect(
        isInternalReadProxyAuditEvent(
          eventWith('ai.kilo.internal_read_proxy.query.failed', dbFailed(errorCode))
        )
      ).toBe(true);
      expect(
        isInternalReadProxyAuditEvent(
          eventWith('ai.kilo.internal_read_proxy.query.failed', upstreamFailed(errorCode))
        )
      ).toBe(true);
    }
    // Absence stays valid for rolling compatibility with queued events.
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.failed', dbFailed())
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.failed', upstreamFailed())
      )
    ).toBe(true);
    for (const invalid of [
      'bad-code',
      'free text error',
      'A'.repeat(65),
      ['phx_', 'A'.repeat(20)].join(''),
    ]) {
      expect(
        isInternalReadProxyAuditEvent(
          eventWith('ai.kilo.internal_read_proxy.query.failed', dbFailed(invalid))
        )
      ).toBe(false);
      expect(
        isInternalReadProxyAuditEvent(
          eventWith('ai.kilo.internal_read_proxy.query.failed', upstreamFailed(invalid))
        )
      ).toBe(false);
    }
  });

  it('rejects an operation that belongs to another service', () => {
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', {
          ...AXIOM_REQUEST_ATTRS,
          operation: 'query',
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', {
          ...AXIOM_REQUEST_ATTRS,
          service: 'r2',
          operation: 'apl',
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.denied', {
          service: 'db',
          tokenId: '22222222-2222-4222-8222-222222222222',
          operation: 'apl',
          reason: 'forbidden',
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.denied', {
          service: 'sentry',
          tokenId: '22222222-2222-4222-8222-222222222222',
          operation: 'list',
          reason: 'forbidden',
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.denied', {
          service: 'posthog',
          tokenId: '22222222-2222-4222-8222-222222222222',
          operation: 'query',
          reason: 'forbidden',
        })
      )
    ).toBe(false);
  });

  it('rejects upstream credentials and JWTs in any attribute value', () => {
    // Fixtures are assembled from parts so secret scanners do not flag the test file itself.
    for (const leaked of [
      'xaat-0123456789abcdef',
      'xapt-0123456789abcdef',
      'sntrys_eyJpYXQiOjE3MDAwMDAwMDB9',
      'sntryu_0123456789abcdef',
      `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.signature`,
      ['sk', '-proj-', 'a'.repeat(20)].join(''),
      ['gh', 'p_', 'a'.repeat(36)].join(''),
      ['github', '_pat_', 'a'.repeat(40)].join(''),
      ['kilo', '_pat_', 'a'.repeat(43), 'bcdefg'].join(''),
      ['kilo', '_bot_', 'a'.repeat(43), 'bcdefg'].join(''),
      'Authorization: Bearer abc.def-ghi',
      'authorization: Basic dXNlcjpwYXNz',
      ['https://', '0123abcdef', '@o1.ingest.sentry.io/42'].join(''),
    ]) {
      expect(
        isInternalReadProxyAuditEvent(
          eventWith('ai.kilo.internal_read_proxy.query.admitted', {
            ...AXIOM_REQUEST_ATTRS,
            requestPreview: `['logs'] | where token == '${leaked}'`,
          })
        )
      ).toBe(false);
    }
  });

  it('keeps SQL Bearer/Basic aliases and lowercase identifiers in previews', () => {
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', {
          ...AXIOM_REQUEST_ATTRS,
          requestPreview: "['logs'] | project basic plan, bearer kind, task-0123456789abcdefgh",
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            attributes: {
              ...sampleEvent().data.attributes,
              sqlPreview:
                'SELECT 1 AS Bearer, 2 AS Basic, t.authorization = basic, surveyj.users.id, (ARRAY[1,2])[t$authorization:basic + 1] FROM v',
            },
          },
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            attributes: {
              ...sampleEvent().data.attributes,
              sqlPreview: 'Authorization: Basic dXNlcjpwYXNz',
            },
          },
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            attributes: {
              ...sampleEvent().data.attributes,
              sqlPreview: ['Authorization: Bearer ', 'null', '.longopaquetoken'].join(''),
            },
          },
        })
      )
    ).toBe(false);
  });

  it('maps upstream service refusals to HTTP statuses', () => {
    expect(InternalReadProxyServiceErrorSchema.parse({ status: 'not_found' })).toEqual({
      status: 'not_found',
    });
    expect(InternalReadProxyServiceErrorSchema.safeParse({ status: 'ok' }).success).toBe(false);
    expect(serviceResultHttpStatus({ status: 'ok' })).toBe(200);
    expect(serviceResultHttpStatus({ status: 'not_found' })).toBe(404);
    expect(serviceResultHttpStatus({ status: 'not_configured' })).toBe(503);
    expect(serviceResultHttpStatus({ status: 'unavailable', retryAfterSeconds: 10 })).toBe(503);
    expect(
      serviceResultHttpStatus({ status: 'query_error', code: 'upstream_400', message: 'bad' })
    ).toBe(400);
    expect(serviceResultHttpStatus({ status: 'timeout' })).toBe(408);
    expect(serviceResultHttpStatus({ status: 'response_too_large' })).toBe(502);
  });

  it('accepts attemptId on every query audit branch and rejects non-uuid attemptId', () => {
    const attemptId = '33333333-3333-4333-8333-333333333333';
    const dbRequest = {
      service: 'db',
      tokenId: '22222222-2222-4222-8222-222222222222',
      attemptId,
      operation: 'query',
      sqlSha256: 'a'.repeat(64),
      sqlLength: 12,
      sqlPreview: 'SELECT 1',
    };
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', dbRequest)
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.executed', {
          ...dbRequest,
          resultStatus: 'ok',
          durationMs: 3,
          bytesOut: 42,
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.failed', {
          ...dbRequest,
          resultStatus: 'query_error',
          bytesOut: 42,
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.denied', {
          service: 'db',
          tokenId: '22222222-2222-4222-8222-222222222222',
          attemptId,
          operation: 'query',
          reason: 'revoked_session',
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', {
          ...AXIOM_REQUEST_ATTRS,
          attemptId,
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.denied', {
          service: 'r2',
          tokenId: '22222222-2222-4222-8222-222222222222',
          attemptId,
          operation: 'get',
          reason: 'revoked_session',
        })
      )
    ).toBe(true);
    for (const bad of [
      eventWith('ai.kilo.internal_read_proxy.query.admitted', { ...dbRequest, attemptId: 'x' }),
      eventWith('ai.kilo.internal_read_proxy.query.denied', {
        service: 'db',
        tokenId: '22222222-2222-4222-8222-222222222222',
        attemptId: 'not-a-uuid',
        operation: 'query',
        reason: 'revoked_session',
      }),
    ]) {
      expect(isInternalReadProxyAuditEvent(bad)).toBe(false);
    }
    // Absence stays valid for rolling compatibility with in-flight queued events.
    const { attemptId: _omit, ...withoutAttemptId } = dbRequest;
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.admitted', withoutAttemptId)
      )
    ).toBe(true);
  });

  it('accepts token.issued allowedBuckets and query.denied upstream target (R2 readiness)', () => {
    const issued = {
      service: 'r2',
      tokenId: '22222222-2222-4222-8222-222222222222',
      ttlDays: 7,
      permissionGeneration: 1,
      expiresAt: '2026-12-17T00:00:00.000Z',
    };
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.token.issued', {
          ...issued,
          allowedBuckets: ['kilocode-sessions', 'cloud-agent-runtime'],
        })
      )
    ).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(eventWith('ai.kilo.internal_read_proxy.token.issued', issued))
    ).toBe(false);
    for (const allowedBuckets of [
      [],
      ['kilo-audit-archive'],
      ['user-data-export'],
      ['not-an-allowlisted-bucket'],
      ['Bad_Bucket!'],
      ['ab'],
      ['-abc'],
      Array(33).fill('bucket-1'),
    ]) {
      expect(
        isInternalReadProxyAuditEvent(
          eventWith('ai.kilo.internal_read_proxy.token.issued', { ...issued, allowedBuckets })
        )
      ).toBe(false);
    }
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.denied', {
          service: 'r2',
          tokenId: '22222222-2222-4222-8222-222222222222',
          operation: 'get',
          target: 'kilo-audit-archive',
          reason: 'revoked_session',
        })
      )
    ).toBe(true);
    // `target` is upstream-only: a db denial carrying it must fail strict validation.
    expect(
      isInternalReadProxyAuditEvent(
        eventWith('ai.kilo.internal_read_proxy.query.denied', {
          service: 'db',
          tokenId: '22222222-2222-4222-8222-222222222222',
          operation: 'query',
          target: 'kilo-audit-archive',
          reason: 'revoked_session',
        })
      )
    ).toBe(false);
  });

  it('computes deterministic canonical mint binding digests across bucket/grant ordering and distinguishes broader scopes', async () => {
    const dbDefault = await internalReadProxyMintBindingTarget({ service: 'db' });
    const dbExplicit7 = await internalReadProxyMintBindingTarget({ service: 'db', ttlDays: 7 });
    expect(dbDefault).toEqual(dbExplicit7);
    expect(InternalReadProxyMintBindingTargetSchema.safeParse(dbDefault).success).toBe(true);
    expect(
      InternalReadProxyMintDecisionBindingSchema.safeParse({
        action: 'read_proxy_mint',
        ...dbDefault,
      }).success
    ).toBe(true);

    // Bucket and grant ordering + duplicates canonicalize to one digest.
    const r2BucketsA = await hashInternalReadProxyMintParams({
      service: 'r2',
      ttlDays: 1,
      allowedBuckets: ['kilocode-sessions', 'cloud-agent-runtime', 'kilocode-sessions'],
    });
    const r2BucketsB = await hashInternalReadProxyMintParams({
      service: 'r2',
      ttlDays: 1,
      allowedBuckets: ['cloud-agent-runtime', 'kilocode-sessions'],
    });
    expect(r2BucketsA).toBe(r2BucketsB);

    const r2GrantsA = await hashInternalReadProxyMintParams({
      service: 'r2',
      ttlDays: 7,
      allowedGrants: [
        { bucket: 'kilocode-sessions', prefixes: ['b/', 'a/', 'a/'] },
        { bucket: 'cloud-agent-runtime', prefixes: ['releases/'] },
      ],
    });
    const r2GrantsB = await hashInternalReadProxyMintParams({
      service: 'r2',
      ttlDays: 7,
      allowedGrants: [
        { bucket: 'cloud-agent-runtime', prefixes: ['releases/'] },
        { bucket: 'kilocode-sessions', prefixes: ['a/', 'b/'] },
      ],
    });
    expect(r2GrantsA).toBe(r2GrantsB);

    // Any widening in service, ttlDays, buckets, grants, or buckets-vs-grants changes the digest.
    const broaderService = await hashInternalReadProxyMintParams({ service: 'axiom', ttlDays: 7 });
    const broaderTtl = await hashInternalReadProxyMintParams({ service: 'db', ttlDays: 30 });
    const singleBucket = await hashInternalReadProxyMintParams({
      service: 'r2',
      ttlDays: 1,
      allowedBuckets: ['cloud-agent-runtime'],
    });
    const wholeBucketGrant = await hashInternalReadProxyMintParams({
      service: 'r2',
      ttlDays: 1,
      allowedGrants: [{ bucket: 'cloud-agent-runtime', prefixes: [''] }],
    });
    const widerPrefixGrant = await hashInternalReadProxyMintParams({
      service: 'r2',
      ttlDays: 7,
      allowedGrants: [
        { bucket: 'cloud-agent-runtime', prefixes: ['releases/'] },
        { bucket: 'kilocode-sessions', prefixes: [''] },
      ],
    });
    expect(dbDefault.params_hash).not.toBe(broaderService);
    expect(dbDefault.params_hash).not.toBe(broaderTtl);
    expect(singleBucket).not.toBe(r2BucketsA);
    expect(singleBucket).not.toBe(wholeBucketGrant);
    expect(r2GrantsA).not.toBe(widerPrefixGrant);
  });

  it('shares the read_proxy_mint decision action contract across entrypoints and schemas', () => {
    expect(INTERNAL_READ_PROXY_MINT_ACTION).toBe('read_proxy_mint');
    expect(INTERNAL_READ_PROXY_MINT_ACTION).toBe(SERVICE_NAME_MINT_ACTION);
    const binding = {
      action: INTERNAL_READ_PROXY_MINT_ACTION,
      service: 'db',
      ttl_days: 7,
      params_hash: 'a'.repeat(64),
    };
    expect(InternalReadProxyMintDecisionBindingSchema.safeParse(binding).success).toBe(true);
    expect(
      InternalReadProxyMintDecisionBindingSchema.safeParse({
        ...binding,
        action: 'read_proxy_mint_mismatch',
      }).success
    ).toBe(false);
  });
});
