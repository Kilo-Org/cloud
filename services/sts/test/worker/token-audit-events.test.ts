import {
  AuditBatchTooLargeError,
  AuditEventInvalidError,
  AuditEventSchema,
  OCSF_API_ACTIVITY,
  assertRelayable,
  encodeAuditBatch,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { type Denial } from '../../src/audit/denials';
import {
  deniedEvent,
  stsSource,
  tokenIssuedEvent,
  tokenKeyRotatedEvent,
} from '../../src/audit/events';

// The token events as STS builds them, at their largest: they must pass the producer-side check
// before every append, and travel alone and in full batches. The audit relay's own tests decode,
// archive and ingest the same shapes (services/audit-relay/test/token-events.test.ts).

const STREAM = 'sts:production:tokens:3';
/** The longest names the schemas allow: a workload or audience of 63, a scope of 127 characters. */
const WORKLOAD = `w${'x'.repeat(62)}`;
const KID = 'k'.repeat(43);

function longest(index: number): { audience: string; scope: string } {
  const audience = `${index}${'a'.repeat(62)}`;
  return { audience, scope: `${audience}:${'p'.repeat(127 - audience.length - 1)}` };
}

function issued(): AuditEvent {
  return tokenIssuedEvent({
    environment: 'production',
    workload: WORKLOAD,
    identity: 'vercel',
    kid: KID,
    issuedAt: 1_795_600_000,
    expiresAt: 1_795_600_300,
    attestationCapped: true,
    tokens: Array.from({ length: 8 }, (_unused, index) => ({
      jti: crypto.randomUUID(),
      ...longest(index),
    })),
  });
}

function denied(): AuditEvent {
  return deniedEvent(
    {
      environment: 'production',
      count: 1_000,
      windowStart: '2026-11-26T12:00:00.000Z',
      overflow: false,
    },
    {
      kind: 'token',
      channel: 'http',
      reason: 'environment_mismatch',
      actor: `vercel:team_${'t'.repeat(59)}/prj_${'p'.repeat(60)}`.slice(0, 256),
      ...longest(7),
      claims: Object.fromEntries(
        Array.from({ length: 16 }, (_unused, index) => [`claim_${index}`, 'v'.repeat(256)])
      ),
    }
  );
}

function rotated(): AuditEvent {
  return tokenKeyRotatedEvent({
    environment: 'production',
    change: { change: 'activated', kid: KID, retiredKid: 'r'.repeat(43) },
  });
}

describe('STS token audit events', () => {
  it('takes a CI denial activity from its operation, or from its id on a row without one', () => {
    const window = {
      environment: 'production' as const,
      count: 1,
      windowStart: '2026-11-26T12:00:00.000Z',
      overflow: false,
    };
    const deploy = {
      kind: 'deploy_token' as const,
      channel: 'http' as const,
      reason: 'not_owner' as const,
      actor: 'ci-deploy',
      claims: {},
    };
    // A create names its token, and a revoke may not: the id never decides the activity.
    expect(
      deniedEvent(window, { ...deploy, operation: 'create' as const, tokenId: 'a'.repeat(32) }).data
        .activityId
    ).toBe(OCSF_API_ACTIVITY.create);
    expect(deniedEvent(window, { ...deploy, operation: 'revoke' as const }).data.activityId).toBe(
      OCSF_API_ACTIVITY.delete
    );

    const lease = {
      kind: 'db_migration_lease' as const,
      channel: 'http' as const,
      reason: 'not_owner' as const,
      actor: 'ci-db-migrate',
      claims: {},
    };
    expect(
      deniedEvent(window, { ...lease, operation: 'create' as const, leaseId: crypto.randomUUID() })
        .data.activityId
    ).toBe(OCSF_API_ACTIVITY.create);
    expect(deniedEvent(window, { ...lease, operation: 'revoke' as const }).data.activityId).toBe(
      OCSF_API_ACTIVITY.delete
    );

    // A row in flight from before `operation` existed names only its id: a revoke names one.
    expect(deniedEvent(window, { ...deploy, tokenId: 'a'.repeat(32) }).data.activityId).toBe(
      OCSF_API_ACTIVITY.delete
    );
    expect(deniedEvent(window, { ...lease, leaseId: crypto.randomUUID() }).data.activityId).toBe(
      OCSF_API_ACTIVITY.delete
    );
    expect(deniedEvent(window, { ...deploy }).data.activityId).toBe(OCSF_API_ACTIVITY.create);
  });

  it('audits legacy bundle rows but rejects an unrecognized denial kind', () => {
    const window = {
      environment: 'production' as const,
      count: 1,
      windowStart: '2026-11-26T12:00:00.000Z',
      overflow: false,
    };
    const base = {
      channel: 'http' as const,
      reason: 'identity_rejected' as const,
      actor: 'ci-configured',
      claims: {},
    };
    expect(deniedEvent(window, base).type).toBe('ai.kilo.sts.bundle.denied');
    expect(deniedEvent(window, { ...base, kind: 'bundle' as const }).type).toBe(
      'ai.kilo.sts.bundle.denied'
    );
    const unknown = { ...base, kind: 'future_kind' } as unknown as Denial;
    expect(() => deniedEvent(window, unknown)).toThrow(/unknown denial kind: future_kind/);
  });

  it('pass the producer-side check at their largest, alone and in a full batch', async () => {
    for (const event of [issued(), denied(), rotated()]) {
      await expect(assertRelayable(STREAM, event)).resolves.toBeUndefined();
    }
    expect(issued().data.attributes).toMatchObject({ tokenCount: 8 });
    expect(new TextEncoder().encode(JSON.stringify(denied())).byteLength).toBeLessThan(50_000);

    // 500 of the largest issued rows exceed one message; the relay splits such a batch in two.
    const events = Array.from({ length: 500 }, () => issued());
    const batch = { schemaVersion: 1 as const, stream: STREAM, fromSeq: 1, toSeq: 500, events };
    await expect(encodeAuditBatch(batch)).rejects.toBeInstanceOf(AuditBatchTooLargeError);
    const half = { ...batch, toSeq: 50, events: events.slice(0, 50) };
    await expect(encodeAuditBatch(half)).resolves.toBeInstanceOf(Uint8Array);
  });

  it('refuse an event with a nested attribute before it reaches the log or the queue', async () => {
    const event = issued();
    const nested = {
      ...event,
      data: { ...event.data, attributes: { ...event.data.attributes, tokens: { jti: 'x' } } },
    } as unknown as AuditEvent;
    await expect(assertRelayable(STREAM, nested)).rejects.toBeInstanceOf(AuditEventInvalidError);
  });

  it('accept a development source and refuse the retired staging source', () => {
    const event = issued();
    expect(stsSource('production')).toBe('kilo:sts:production');
    expect(stsSource('development')).toBe('kilo:sts:development');
    expect(event.source).toBe(stsSource('production'));
    expect(AuditEventSchema.safeParse({ ...event, source: stsSource('development') }).success).toBe(
      true
    );
    expect(AuditEventSchema.safeParse({ ...event, source: 'kilo:sts:staging' }).success).toBe(
      false
    );
  });
});
