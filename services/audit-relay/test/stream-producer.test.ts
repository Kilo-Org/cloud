import {
  AUDIT_QUEUES,
  AUDIT_SHARD_COUNT,
  CREDENTIAL_ISSUANCE_QUEUES,
  CREDENTIAL_ISSUANCE_TYPE,
  INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX,
  INTERNAL_READ_PROXY_AUDIT_SOURCE_PREFIX,
  INTERNAL_READ_PROXY_AUDIT_STREAMS,
  INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX,
  auditDeadLetterQueue,
  auditStreamName,
  credentialIssuanceSource,
  credentialIssuanceStream,
  internalReadProxyAuditSource,
  utsSource,
  type AuditBatch,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_ISSUANCE_QUEUES as RELAY_CREDENTIAL_ISSUANCE_QUEUES,
  isInternalReadProxyDelivery,
  streamRefusal,
} from '../src/relay/stream-producer';

const LOCAL_QUEUE = AUDIT_QUEUES['internal-read-proxy'].development;

function queryBatch(stream: string, source: string, type: string): AuditBatch {
  const event: AuditEvent = {
    specversion: '1.0',
    id: '11111111-1111-4111-8111-111111111111',
    source,
    type,
    time: '2026-12-10T00:00:00.000Z',
    datacontenttype: 'application/json',
    data: {
      classUid: 6003,
      activityId: 2,
      outcome: 'success',
      actor: { kind: 'user', id: 'user-1' },
      attributes: {
        service: 'db',
        tokenId: '22222222-2222-4222-8222-222222222222',
        sqlSha256: 'a'.repeat(64),
        sqlLength: 10,
        sqlPreview: 'SELECT 1',
        durationMs: 5,
        rowCount: 1,
        truncated: false,
        bytesOut: 64,
      },
    },
  };
  return { schemaVersion: 1, stream, fromSeq: 1, toSeq: 1, events: [event] };
}

describe('internal-read-proxy stream producer contracts', () => {
  it('classifies proxy batches by the canonical stream, source, and event-type prefixes', () => {
    expect(INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX).toBe('internal-read-proxy:');
    expect(INTERNAL_READ_PROXY_AUDIT_SOURCE_PREFIX).toBe('kilo:internal-read-proxy:');
    expect(INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX).toBe('ai.kilo.internal_read_proxy.');

    expect(
      isInternalReadProxyDelivery('kilo-audit-local', {
        stream: `${INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX}development:query:0`,
      })
    ).toBe(true);
    expect(
      isInternalReadProxyDelivery('kilo-audit-local', {
        events: [{ source: internalReadProxyAuditSource('development') }],
      })
    ).toBe(true);
    expect(
      isInternalReadProxyDelivery('kilo-audit-local', {
        events: [{ type: `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}query.executed` }],
      })
    ).toBe(true);
    expect(
      isInternalReadProxyDelivery(
        'kilo-audit-local',
        queryBatch(
          'sts:development:bundle:web',
          'kilo:sts:development',
          'ai.kilo.sts.bundle.delivered'
        )
      )
    ).toBe(false);
  });

  it('validates proxy streams and sources against the canonical contracts', () => {
    const valid = queryBatch(
      INTERNAL_READ_PROXY_AUDIT_STREAMS.query('development', 0),
      internalReadProxyAuditSource('development'),
      `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}query.executed`
    );
    expect(valid.stream).toBe('internal-read-proxy:development:query:0');
    expect(valid.events[0]?.source).toBe('kilo:internal-read-proxy:development');
    expect(streamRefusal(valid, LOCAL_QUEUE, 'development')).toBeNull();
    expect(
      streamRefusal({ ...valid, stream: 'sts:development:bundle:web' }, LOCAL_QUEUE, 'development')
    ).toBe('stream_not_allowed');
    expect(
      streamRefusal(
        {
          ...valid,
          events: [{ ...valid.events[0]!, source: 'kilo:sts:development' }],
        },
        LOCAL_QUEUE,
        'development'
      )
    ).toBe('source_mismatch');
    expect(
      streamRefusal(valid, AUDIT_QUEUES['internal-read-proxy'].production, 'development')
    ).toBe('environment_mismatch');
  });

  it('routes audit batches through canonical queue names and dead-letter queues', () => {
    expect(AUDIT_QUEUES['internal-read-proxy'].development).toBe(
      'kilo-audit-internal-read-proxy-local'
    );
    expect(auditDeadLetterQueue(LOCAL_QUEUE)).toBe('kilo-audit-internal-read-proxy-local-dlq');
    expect(RELAY_CREDENTIAL_ISSUANCE_QUEUES).toBe(CREDENTIAL_ISSUANCE_QUEUES);

    const production = queryBatch(
      INTERNAL_READ_PROXY_AUDIT_STREAMS.query('production', 0),
      internalReadProxyAuditSource('production'),
      `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}query.executed`
    );
    expect(
      streamRefusal(production, AUDIT_QUEUES['internal-read-proxy'].production, 'production')
    ).toBeNull();
    expect(
      streamRefusal(
        production,
        auditDeadLetterQueue(AUDIT_QUEUES['internal-read-proxy'].production),
        'production'
      )
    ).toBeNull();

    const development = queryBatch(
      INTERNAL_READ_PROXY_AUDIT_STREAMS.query('development', 0),
      internalReadProxyAuditSource('development'),
      `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}query.executed`
    );
    expect(streamRefusal(development, auditDeadLetterQueue(LOCAL_QUEUE), 'development')).toBeNull();
    expect(isInternalReadProxyDelivery(auditDeadLetterQueue(LOCAL_QUEUE), {})).toBe(true);
  });
});

describe('canonical audit queue ownership table', () => {
  type Environment = 'development' | 'production';
  type ProducerKind = keyof typeof AUDIT_QUEUES;
  const environments: Environment[] = ['development', 'production'];

  function batchFor(kind: ProducerKind, environment: Environment): AuditBatch {
    if (kind === 'sts') {
      return queryBatch(
        `sts:${environment}:bundle:web`,
        `kilo:sts:${environment}`,
        'ai.kilo.sts.bundle.delivered'
      );
    }
    if (kind === 'uts') {
      return queryBatch(
        auditStreamName(environment, 0),
        utsSource(environment),
        'ai.kilo.uts.token.issued'
      );
    }
    return queryBatch(
      INTERNAL_READ_PROXY_AUDIT_STREAMS.query(environment, 0),
      internalReadProxyAuditSource(environment),
      `${INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}query.executed`
    );
  }

  const entries = (
    Object.entries(AUDIT_QUEUES) as Array<[ProducerKind, Record<Environment, string>]>
  ).flatMap(([kind, queues]) => environments.map(environment => ({ kind, environment, queues })));

  it.each(entries)(
    'maps canonical $kind/$environment primary and dead-letter queues to their owner',
    ({ kind, environment, queues }) => {
      const queue = queues[environment];
      const otherEnvironment: Environment =
        environment === 'production' ? 'development' : 'production';
      const valid = batchFor(kind, environment);

      for (const targetQueue of [queue, auditDeadLetterQueue(queue)]) {
        expect(streamRefusal(valid, targetQueue, environment)).toBeNull();
        expect(
          streamRefusal(
            { ...valid, stream: batchFor(kind, otherEnvironment).stream },
            targetQueue,
            environment
          )
        ).toBe('stream_not_allowed');
        expect(
          streamRefusal(
            {
              ...valid,
              events: [{ ...valid.events[0]!, source: `kilo:other-producer:${environment}` }],
            },
            targetQueue,
            environment
          )
        ).toBe('source_mismatch');
      }

      expect(
        streamRefusal(valid, auditDeadLetterQueue(auditDeadLetterQueue(queue)), environment)
      ).toBe('queue_not_allowed');
    }
  );
});

describe('UTS audit stream producer contracts', () => {
  const queue = AUDIT_QUEUES.uts.development;
  const source = utsSource('development');
  const type = 'ai.kilo.uts.token.issued';

  it('accepts exactly the canonical 0-7 shard streams', () => {
    expect(AUDIT_SHARD_COUNT).toBe(8);
    for (let shard = 0; shard < AUDIT_SHARD_COUNT; shard += 1) {
      const stream = auditStreamName('development', shard);
      expect(stream).toBe(`uts:development:${shard}`);
      expect(streamRefusal(queryBatch(stream, source, type), queue, 'development')).toBeNull();
    }
  });

  it.each([
    'uts:development:8',
    'uts:development:10',
    'uts:development:x',
    'uts:development:',
    'sts:development:0',
  ])('refuses non-canonical UTS stream %s', stream => {
    expect(streamRefusal(queryBatch(stream, source, type), queue, 'development')).toBe(
      'stream_not_allowed'
    );
  });

  it('refuses UTS batches whose events name another producer, environment, or type', () => {
    const valid = queryBatch('uts:development:0', source, type);
    for (const event of [
      { ...valid.events[0]!, source: 'kilo:sts:development' },
      { ...valid.events[0]!, source: 'kilo:uts:production' },
      { ...valid.events[0]!, type: 'ai.kilo.sts.bundle.delivered' },
    ]) {
      expect(streamRefusal({ ...valid, events: [event] }, queue, 'development')).toBe(
        'source_mismatch'
      );
    }
  });
});

describe('credential-issuance stream producer contracts', () => {
  type Environment = 'development' | 'production';
  type ReceiptProducer = 'web' | 'uts';
  const environments: Environment[] = ['development', 'production'];
  const producers: ReceiptProducer[] = ['web', 'uts'];
  for (const environment of environments) {
    for (const producer of producers) {
      const queue = CREDENTIAL_ISSUANCE_QUEUES[environment][producer];

      function receiptEvent(): AuditEvent {
        const attributes =
          producer === 'web'
            ? {
                producer: 'web' as const,
                route: 'nextauth_session' as const,
                version: 'dpl_CredentialReceiptTest',
                family: 'legacy' as const,
                kind: 'browser_session' as const,
                flow: 'sign_in' as const,
                change: 'created' as const,
              }
            : {
                producer: 'uts' as const,
                route: 'device_token' as const,
                version: crypto.randomUUID(),
                family: 'uts' as const,
                kind: 'refresh' as const,
                flow: 'device_code' as const,
                change: 'created' as const,
              };
        return {
          specversion: '1.0',
          id: crypto.randomUUID(),
          source: credentialIssuanceSource(environment),
          type: CREDENTIAL_ISSUANCE_TYPE,
          time: '2026-12-10T00:00:00.000Z',
          datacontenttype: 'application/json',
          data: {
            classUid: 6003,
            activityId: 1,
            outcome: 'success',
            actor: { kind: 'system', id: producer },
            attributes,
          },
        };
      }

      const canonicalStream = credentialIssuanceStream(environment, producer);
      const validBatch: AuditBatch = {
        schemaVersion: 1,
        stream: canonicalStream,
        fromSeq: 1,
        toSeq: 1,
        events: [receiptEvent()],
      };
      const otherProducer: ReceiptProducer = producer === 'web' ? 'uts' : 'web';
      const otherEnvironment: Environment =
        environment === 'production' ? 'development' : 'production';

      it.each([
        ['primary', queue],
        ['dead-letter', auditDeadLetterQueue(queue)],
      ])(
        `accepts exact ${producer}/${environment} credential-issuance streams on %s queues`,
        (_, targetQueue) => {
          expect(streamRefusal(validBatch, targetQueue, environment)).toBeNull();
        }
      );

      it.each([
        ['primary', queue],
        ['dead-letter', auditDeadLetterQueue(queue)],
      ])(
        `refuses non-exact ${producer}/${environment} credential-issuance streams on %s queues`,
        (_, targetQueue) => {
          for (const stream of [
            credentialIssuanceStream(environment, otherProducer),
            credentialIssuanceStream(otherEnvironment, producer),
            `${canonicalStream}:extra`,
            `${canonicalStream}-v2`,
            auditStreamName(environment, 0),
            `sts:${environment}:bundle:web`,
          ]) {
            expect(streamRefusal({ ...validBatch, stream }, targetQueue, environment)).toBe(
              'stream_not_allowed'
            );
          }
        }
      );

      it.each([
        ['primary', queue],
        ['dead-letter', auditDeadLetterQueue(queue)],
      ])(
        `refuses cross-environment ${producer}/${environment} deliveries on %s queues`,
        (_, targetQueue) => {
          expect(streamRefusal(validBatch, targetQueue, otherEnvironment)).toBe(
            'environment_mismatch'
          );
        }
      );
    }
  }
});
