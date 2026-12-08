import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import {
  INFISICAL_AUDIT_EXPORT_PREFIXES,
  runInfisicalAuditExport,
} from '../src/infisical-audit-export';
import { getRegistryDOStub } from '../src/dos/RegistryDO';
import { gzipText, putImmutable } from '../src/relay/archive';
import {
  INFISICAL_AUDIT_TOKEN_SECRET,
  infisicalAuditEvent,
  infisicalHourlyKey,
  infisicalJsonl,
  sanitizeInfisicalAuditLog,
  sha256Hex,
} from '../src/relay/infisical-audit';
import { env, listObjectKeys } from './helpers';

const AXIOM_URL = 'https://axiom.test/';
const INFISICAL_URL = 'https://infisical.test/api/v1/organization/audit-logs';

const LOG_A = '11111111-1111-4111-8111-111111111111';
const LOG_B = '22222222-2222-4222-8222-222222222222';

function rawLog(id: string, createdAt: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    ipAddress: '203.0.113.9',
    userAgent: 'Mozilla/5.0 raw-agent-string',
    userAgentType: 'web',
    expiresAt: '2027-01-01T00:00:00.000Z',
    createdAt,
    updatedAt: createdAt,
    orgId: '00000000-0000-4000-8000-000000000001',
    projectId: 'project-1',
    projectName: 'Kilo',
    event: {
      type: 'get-secret',
      class: 'data-access',
      metadata: {
        environment: 'prod',
        secretPath: '/db',
        secretKey: 'DATABASE_URL',
        secretVersion: 3,
        value: 'super-secret-value',
      },
    },
    actor: {
      type: 'user',
      metadata: {
        userId: 'user-1',
        email: 'person@example.com',
        username: 'person',
        permission: { roles: ['admin'] },
      },
    },
    ...overrides,
  };
}

function testEnv(secrets: Record<string, string> = {}): Env {
  return {
    ...env,
    AUDIT_RELAY_LOCAL_SECRETS: JSON.stringify({
      AUDIT_RELAY_AXIOM_TOKEN: 'test-axiom-token',
      ...secrets,
    }),
  };
}

/** Infisical + Axiom sink filtered by the requested `[startDate, endDate)` range. */
function rangeStub(fixture: { createdAt: string }[]) {
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'axiom.test') {
      const body = JSON.parse(String(init?.body ?? '[]')) as unknown[];
      return Response.json({ ingested: body.length, failed: 0 });
    }
    const start = Date.parse(url.searchParams.get('startDate') ?? '');
    const end = Date.parse(url.searchParams.get('endDate') ?? '');
    const offset = Number(url.searchParams.get('offset') ?? '0');
    const limit = Number(url.searchParams.get('limit') ?? '1000');
    const inRange = fixture.filter(log => {
      const at = Date.parse(log.createdAt);
      return at >= start && at < end;
    });
    return Response.json({ auditLogs: inRange.slice(offset, offset + limit) });
  };
  return impl;
}

/** Infisical + Axiom sink; `logs` answers every window, Axiom accepts unless `axiomFails`. */
function sink(logs: unknown[], options: { axiomFails?: boolean } = {}) {
  const requests: string[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push(url);
    if (url.startsWith(AXIOM_URL)) {
      if (options.axiomFails) return new Response('down', { status: 503 });
      const body = JSON.parse(String(init?.body ?? '[]')) as unknown[];
      return Response.json({ ingested: body.length, failed: 0 });
    }
    if (!url.startsWith(INFISICAL_URL)) return new Response('unexpected', { status: 500 });
    return Response.json({ auditLogs: logs });
  };
  return { impl, requests };
}

async function resetCursor(): Promise<void> {
  await getRegistryDOStub(env).writeInfisicalAuditCursor({
    hourlyThrough: null,
    hourlyScannedThrough: null,
    hourlyAnchor: null,
    dailyThrough: null,
    dailyScannedThrough: null,
    dailyAnchor: null,
    axiomDigests: {},
    dailyProgress: null,
    dailyRepair: null,
    hourlyDeferredAttempts: 0,
    pendingHourly: null,
    hourlyGaps: [],
    dailyGaps: [],
  });
}

const TOKEN = { [INFISICAL_AUDIT_TOKEN_SECRET]: 'read-only-token' };

describe('sanitizeInfisicalAuditLog', () => {
  it('keeps operational identifiers and drops raw PII and arbitrary metadata', () => {
    const sanitized = sanitizeInfisicalAuditLog(rawLog(LOG_A, '2026-12-08T09:10:00.000Z'));
    if (!sanitized.ok) throw new Error('expected a sanitized log');
    expect(sanitized.log).toMatchObject({
      id: LOG_A,
      eventType: 'get-secret',
      eventClass: 'data-access',
      actorType: 'user',
      actorId: 'user-1',
      environment: 'prod',
      secretPath: '/db',
      secretKey: 'DATABASE_URL',
      secretVersion: 3,
    });
    expect('ipAddress' in sanitized.log).toBe(false);
    const posted = JSON.stringify(sanitized.log);
    expect(posted).not.toContain('person@example.com');
    expect(posted).not.toContain('raw-agent-string');
    expect(posted).not.toContain('super-secret-value');
    expect(posted).not.toContain('203.0.113.9');
    expect(posted).not.toContain('admin');
  });

  it('produces a CloudEvents envelope with the Infisical id and a failure outcome', () => {
    const sanitized = sanitizeInfisicalAuditLog(
      rawLog(LOG_B, '2026-12-08T09:10:00.000Z', {
        event: { type: 'login-identity-universal-auth-failed', class: 'authentication' },
      })
    );
    if (!sanitized.ok) throw new Error('expected a sanitized log');
    const event = infisicalAuditEvent(sanitized.log, 'production');
    expect(event).toMatchObject({
      id: LOG_B,
      source: 'kilo:infisical-audit:production',
      type: 'ai.kilo.infisical.audit_log',
      time: '2026-12-08T09:10:00.000Z',
      data: { outcome: 'failure', actor: { kind: 'user', id: 'user-1' } },
    });
    expect(event.data.attributes.eventType).toBe('login-identity-universal-auth-failed');
  });

  it('fails a required field visibly and omits only the invalid optional field', () => {
    expect(sanitizeInfisicalAuditLog(rawLog('not-a-uuid', '2026-12-08T09:10:00.000Z'))).toEqual({
      ok: false,
      reason: 'required_field',
    });

    const optional = sanitizeInfisicalAuditLog(
      rawLog(LOG_A, '2026-12-08T09:10:00.000Z', { projectName: { nested: true } })
    );
    if (!optional.ok) throw new Error('expected the row to survive an invalid optional field');
    expect(optional.log.projectName).toBeNull();
    expect(optional.log.id).toBe(LOG_A);
  });

  it('writes one JSONL line per distinct id', () => {
    const first = sanitizeInfisicalAuditLog(rawLog(LOG_A, '2026-12-08T09:10:00.000Z'));
    const duplicate = sanitizeInfisicalAuditLog(rawLog(LOG_A, '2026-12-08T09:10:00.000Z'));
    if (!first.ok || !duplicate.ok) throw new Error('expected sanitized logs');
    const jsonl = infisicalJsonl([first.log, duplicate.log]);
    expect(jsonl.trim().split('\n')).toHaveLength(1);
  });
});

describe('runInfisicalAuditExport', () => {
  it('is a clean no-op while the read-only token is unprovisioned', async () => {
    await resetCursor();
    const mock = sink([]);
    const result = await runInfisicalAuditExport(
      testEnv({}),
      new Date('2026-12-08T10:10:00.000Z'),
      mock.impl
    );
    expect(result).toEqual({ status: 'skipped', reason: 'missing' });
    expect(mock.requests).toEqual([]);
  });

  it('archives the previous hour and reconciles the recent days, then advances its checkpoint', async () => {
    await resetCursor();
    const mock = sink([rawLog(LOG_A, '2026-12-08T09:10:00.000Z')]);
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-08T10:10:00.000Z'),
      mock.impl
    );
    expect(result).toMatchObject({ status: 'ok', hours: 1, days: 2 });

    const hourlyRequest = mock.requests.find(url =>
      url.includes('startDate=2026-12-08T09%3A00%3A00.000Z')
    );
    expect(hourlyRequest).toBeDefined();
    expect(hourlyRequest).toContain('endDate=2026-12-08T10%3A00%3A00.000Z');
    expect(hourlyRequest).toContain('limit=1000');
    expect(hourlyRequest).toContain('offset=0');
    expect(mock.requests.some(url => url.includes('startDate=2026-12-07T00%3A00%3A00.000Z'))).toBe(
      true
    );

    const hourly = await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.hourly);
    const daily = await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.daily);
    expect(hourly).toHaveLength(1);
    expect(hourly[0]).toMatch(/^infisical-audit\/hourly\/2026-12-08T09-[0-9a-f]{64}\.jsonl\.gz$/);
    // 24 hourly parts + 1 manifest per day, 50 objects across the two days.
    expect(daily).toHaveLength(50);
    expect(daily.filter(key => /\/manifest-[0-9a-f]{64}\.json$/.test(key))).toHaveLength(2);
    expect(daily.filter(key => /\/hour-\d{2}-[0-9a-f]{64}\.jsonl\.gz$/.test(key))).toHaveLength(48);
    const manifestKey = daily.find(key =>
      /^infisical-audit\/daily\/2026-12-07\/manifest-[0-9a-f]{64}\.json$/.test(key)
    );
    if (manifestKey === undefined) throw new Error('missing daily manifest');
    const manifestObject = await env.AUDIT_ARCHIVE.get(manifestKey);
    if (manifestObject === null) throw new Error('missing manifest object');
    const manifest = JSON.parse(await new Response(manifestObject.body).text()) as {
      day: string;
      hours: { hour: string; key: string; digest: string; events: number }[];
    };
    expect(manifest.day).toBe('2026-12-07');
    expect(manifest.hours.map(hour => hour.hour)).toEqual(
      Array.from({ length: 24 }, (_, index) => String(index).padStart(2, '0'))
    );
    expect(manifest.hours.every(hour => daily.includes(hour.key))).toBe(true);
    expect(manifest.hours[0]?.events).toBe(1);
    const firstPart = await env.AUDIT_ARCHIVE.get(manifest.hours[0]?.key ?? '');
    if (firstPart === null) throw new Error('missing referenced daily part');
    const firstPartText = await new Response(
      firstPart.body.pipeThrough(new DecompressionStream('gzip'))
    ).text();
    expect(firstPartText.trim().split('\n')).toHaveLength(1);
    expect(firstPartText).toContain(LOG_A);

    const object = await env.AUDIT_ARCHIVE.get(hourly[0]);
    if (object === null) throw new Error('missing hourly archive');
    const text = await new Response(
      object.body.pipeThrough(new DecompressionStream('gzip'))
    ).text();
    expect(text).toContain(LOG_A);
    expect(text).not.toContain('person@example.com');
    expect(text).not.toContain('raw-agent-string');
    expect(text).not.toContain('super-secret-value');

    // Axiom received the sanitized CloudEvents envelope, once per exported window.
    expect(mock.requests.filter(url => url.startsWith(AXIOM_URL)).length).toBeGreaterThan(0);

    // The checkpoint moved, so an immediate rerun has nothing to export.
    const again = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-08T10:10:00.000Z'),
      mock.impl
    );
    expect(again).toMatchObject({ status: 'ok', hours: 0, days: 2 });
    expect(await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.hourly)).toHaveLength(1);
  });

  it('keeps the checkpoint when Axiom fails, and the retry writes nothing new to R2', async () => {
    await resetCursor();
    const logs = [rawLog(LOG_B, '2026-12-08T11:10:00.000Z')];
    const failing = sink(logs, { axiomFails: true });
    const failed = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-08T12:10:00.000Z'),
      failing.impl
    );
    expect(failed).toMatchObject({ status: 'failed' });
    const stored = await getRegistryDOStub(env).readInfisicalAuditCursor();
    expect(stored.hourlyThrough).toBeNull();

    const healthy = sink(logs);
    const retried = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-08T12:10:00.000Z'),
      healthy.impl
    );
    expect(retried).toMatchObject({ status: 'ok', hours: 1 });
    const after = await getRegistryDOStub(env).readInfisicalAuditCursor();
    expect(after.hourlyThrough).toBe('2026-12-08T11:00:00.000Z');
    // The R2 write is content-addressed, so the retry found the same object.
    const hourly = await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.hourly);
    expect(hourly.filter(key => key.includes('2026-12-08T11'))).toHaveLength(1);
  });

  it('does nothing while the exporter is disabled', async () => {
    const mock = sink([]);
    const result = await runInfisicalAuditExport(
      { ...testEnv(TOKEN), INFISICAL_AUDIT_EXPORT_ENABLED: 'false' },
      new Date('2026-12-08T10:10:00.000Z'),
      mock.impl
    );
    expect(result).toEqual({ status: 'skipped', reason: 'disabled' });
    expect(mock.requests).toEqual([]);
  });

  it('shrinks a dense window by time and reads the 1-minute floor completely', async () => {
    await resetCursor();
    const START = Date.parse('2026-12-08T13:10:00.000Z');
    // 1500 events inside 90 seconds: the 112.5 s parent exceeds one page and
    // splits into 56.25 s leaves, each under one page.
    const fixture = Array.from({ length: 1500 }, (_, index) =>
      rawLog(
        `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`,
        new Date(START + Math.floor((index * 90_000) / 1500)).toISOString()
      )
    );
    const requests: { start: number; end: number }[] = [];
    const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'axiom.test') {
        const body = JSON.parse(String(init?.body ?? '[]')) as unknown[];
        return Response.json({ ingested: body.length, failed: 0 });
      }
      const start = Date.parse(url.searchParams.get('startDate') ?? '');
      const end = Date.parse(url.searchParams.get('endDate') ?? '');
      requests.push({ start, end });
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '1000');
      const inRange = fixture.filter(log => {
        const at = Date.parse(log.createdAt);
        return at >= start && at < end;
      });
      return Response.json({ auditLogs: inRange.slice(offset, offset + limit) });
    };
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-08T14:10:00.000Z'),
      impl
    );
    expect(result).toMatchObject({ status: 'ok', hours: 1 });

    const hourly = await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.hourly);
    const object = await env.AUDIT_ARCHIVE.get(
      hourly.find(key => key.includes('/2026-12-08T13-')) ?? ''
    );
    if (object === null) throw new Error('missing paged archive');
    const text = await new Response(
      object.body.pipeThrough(new DecompressionStream('gzip'))
    ).text();
    expect(text.trim().split('\n')).toHaveLength(1500);

    // The hour was split (several start dates) down to 1-minute ranges; the
    // floor request carries the 1-second overlap.
    const hourRequests = requests.filter(
      request =>
        request.start >= Date.parse('2026-12-08T13:00:00.000Z') &&
        request.start < Date.parse('2026-12-08T14:00:00.000Z')
    );
    expect(new Set(hourRequests.map(request => request.start)).size).toBeGreaterThan(1);
    // The floor is a 56,250 ms leaf plus the 1 s overlap; never a full minute.
    const floorRequests = hourRequests.filter(request => request.end - request.start <= 61_000);
    expect(floorRequests.length).toBeGreaterThan(0);
  });

  it('records an unexportable hour as a durable gap and keeps later hours moving', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T08:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T08:00:00.000Z',
      hourlyAnchor: '2026-12-10T08:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: null,
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [],
      dailyGaps: [],
    });

    // 2000 events inside the 09:10 minute: the 56.25 s leaf is still a full
    // page, which is a permanent size failure at the floor.
    const START = Date.parse('2026-12-10T09:10:00.000Z');
    const fixture = Array.from({ length: 2000 }, (_, index) =>
      rawLog(
        `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`,
        new Date(START + Math.floor((index * 56_000) / 2000)).toISOString()
      )
    );
    const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'axiom.test') {
        const body = JSON.parse(String(init?.body ?? '[]')) as unknown[];
        return Response.json({ ingested: body.length, failed: 0 });
      }
      const start = Date.parse(url.searchParams.get('startDate') ?? '');
      const end = Date.parse(url.searchParams.get('endDate') ?? '');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '1000');
      const inRange = fixture.filter(log => {
        const at = Date.parse(log.createdAt);
        return at >= start && at < end;
      });
      return Response.json({ auditLogs: inRange.slice(offset, offset + limit) });
    };

    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      impl
    );
    expect(result).toMatchObject({ status: 'incomplete', hours: 2, gaps: 1 });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.hourlyGaps).toHaveLength(1);
    expect(cursor.hourlyGaps[0]?.hourStart).toBe('2026-12-10T09:00:00.000Z');
    expect(cursor.hourlyGaps[0]?.minObservedEvents).toBeGreaterThanOrEqual(1000);
    expect(cursor.hourlyGaps[0]?.minObservedEvents).toBeLessThanOrEqual(2000);
    expect(cursor.hourlyGaps[0]?.sampleEventIds).toHaveLength(32);
    expect(cursor.hourlyGaps[0]?.sampleEventIds?.[0]).toBe('44444444-4444-4444-8444-000000000000');
    // Delivery stays behind the gap; the scan cursor advances past it.
    expect(cursor.hourlyThrough).toBe('2026-12-10T08:00:00.000Z');
    expect(cursor.hourlyScannedThrough).toBe('2026-12-10T11:00:00.000Z');
    const hourly = await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.hourly);
    expect(hourly.some(key => key.includes('/2026-12-10T10-'))).toBe(true);
    expect(hourly.some(key => key.includes('/2026-12-10T11-'))).toBe(true);
    expect(hourly.some(key => key.includes('/2026-12-10T09-'))).toBe(false);
  });

  it('coalesces delivery across an initial-anchor gap once it recovers', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: null,
      hourlyScannedThrough: '2026-12-10T11:00:00.000Z',
      hourlyAnchor: '2026-12-10T09:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: null,
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [{ hourStart: '2026-12-10T09:00:00.000Z', minObservedEvents: 1 }],
      dailyGaps: [],
    });
    const impl = rangeStub([rawLog(LOG_A, '2026-12-10T09:10:00.000Z')]);
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      impl
    );
    expect(result).toMatchObject({ status: 'ok', hours: 1 });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.hourlyGaps).toEqual([]);
    // 09 recovered and 10/11 were already delivered: the boundary crosses all three.
    expect(cursor.hourlyThrough).toBe('2026-12-10T11:00:00.000Z');
    expect(cursor.hourlyScannedThrough).toBe('2026-12-10T11:00:00.000Z');
  });

  it('pending hourly replay clears its gap and coalesces delivery', async () => {
    const sanitized = sanitizeInfisicalAuditLog(rawLog(LOG_A, '2026-12-10T09:10:00.000Z'));
    if (!sanitized.ok) throw new Error('expected a sanitized log');
    const jsonl = infisicalJsonl([sanitized.log]);
    const digest = await sha256Hex(new TextEncoder().encode(jsonl));
    const hour = new Date('2026-12-10T09:00:00.000Z');
    const key = infisicalHourlyKey(hour, digest);
    await putImmutable(env.AUDIT_ARCHIVE, key, await gzipText(jsonl), 'application/gzip');
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: null,
      hourlyScannedThrough: '2026-12-10T09:00:00.000Z',
      hourlyAnchor: '2026-12-10T09:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: null,
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: { hourStart: hour.toISOString(), key, digest },
      hourlyGaps: [{ hourStart: '2026-12-10T09:00:00.000Z', minObservedEvents: 1 }],
      dailyGaps: [],
    });
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub([])
    );
    expect(result).toMatchObject({ status: 'ok' });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.pendingHourly).toBeNull();
    expect(cursor.hourlyGaps).toEqual([]);
    expect(cursor.hourlyThrough).toBe('2026-12-10T11:00:00.000Z');
  });

  it('keeps daily delivery before an incomplete day until it recovers', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T11:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T11:00:00.000Z',
      hourlyAnchor: '2026-12-10T11:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: '2026-12-08T00:00:00.000Z',
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [],
      dailyGaps: [],
    });
    // Day A (2026-12-08) has one unexportable hour; day B (2026-12-09) is empty.
    const START = Date.parse('2026-12-08T00:10:00.000Z');
    const fixture = Array.from({ length: 2000 }, (_, index) =>
      rawLog(
        `55555555-5555-4555-8555-${String(index).padStart(12, '0')}`,
        new Date(START + Math.floor((index * 56_000) / 2000)).toISOString()
      )
    );
    const first = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(fixture)
    );
    expect(first).toMatchObject({ status: 'incomplete', days: 2 });
    const afterFirst = await registry.readInfisicalAuditCursor();
    expect(afterFirst.dailyGaps).toHaveLength(1);
    expect(afterFirst.dailyGaps[0]?.day).toBe('2026-12-08T00:00:00.000Z');
    expect(afterFirst.dailyGaps[0]?.failedHours).toHaveLength(1);
    expect(afterFirst.dailyGaps[0]?.failedHours[0]?.hourStart).toBe('2026-12-08T00:00:00.000Z');
    expect(afterFirst.dailyGaps[0]?.failedHours[0]?.minObservedEvents).toBeGreaterThanOrEqual(1000);
    expect(afterFirst.dailyGaps[0]?.failedHours[0]?.minObservedEvents).toBeLessThanOrEqual(2000);
    expect(afterFirst.dailyGaps[0]?.failedHours[0]?.sampleEventIds).toHaveLength(32);
    expect(afterFirst.dailyGaps[0]?.manifestKey).toMatch(
      /^infisical-audit\/daily\/2026-12-08\/manifest-[0-9a-f]{64}\.json$/
    );
    expect(afterFirst.dailyGaps[0]?.manifestDigest).toMatch(/^[0-9a-f]{64}$/);
    const seededManifest = await env.AUDIT_ARCHIVE.get(afterFirst.dailyGaps[0]?.manifestKey ?? '');
    if (seededManifest === null) throw new Error('missing seeded manifest');
    const seededBytes = new Uint8Array(await new Response(seededManifest.body).arrayBuffer());
    expect(await sha256Hex(seededBytes)).toBe(afterFirst.dailyGaps[0]?.manifestDigest);
    expect(afterFirst.dailyThrough).toBeNull();
    expect(afterFirst.dailyScannedThrough).toBe('2026-12-09T00:00:00.000Z');

    // Recovery is proven by real events, not an empty page.
    const recovery = fixture.map((log, index) => ({
      ...log,
      createdAt: new Date(Date.parse('2026-12-08T00:00:00.000Z') + index * 1700).toISOString(),
    }));
    const recovered = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(recovery)
    );
    expect(recovered).toMatchObject({ status: 'ok' });
    const afterRecovery = await registry.readInfisicalAuditCursor();
    expect(afterRecovery.dailyGaps).toEqual([]);
    expect(afterRecovery.dailyThrough).toBe('2026-12-09T00:00:00.000Z');
  });

  it('keeps a size gap when its retry returns no events', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T08:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T08:00:00.000Z',
      hourlyAnchor: '2026-12-10T08:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: null,
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [{ hourStart: '2026-12-10T09:00:00.000Z', minObservedEvents: 1 }],
      dailyGaps: [],
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub([])
    );
    expect(result).toMatchObject({ status: 'incomplete', gaps: 1 });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.hourlyGaps).toEqual([
      { hourStart: '2026-12-10T09:00:00.000Z', minObservedEvents: 1, unrecoverable: true },
    ]);
    expect(cursor.hourlyThrough).toBe('2026-12-10T08:00:00.000Z');
    expect(
      logged.mock.calls.some(call =>
        String(call[0]).includes('"event":"infisical_audit.gap_unrecoverable"')
      )
    ).toBe(true);
    logged.mockRestore();
  });
  it('keeps an hourly gap when its retry returns fewer events than observed', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T08:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T08:00:00.000Z',
      hourlyAnchor: '2026-12-10T08:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: null,
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [{ hourStart: '2026-12-10T09:00:00.000Z', minObservedEvents: 5 }],
      dailyGaps: [],
    });
    const fewer = [
      rawLog(LOG_A, '2026-12-10T09:10:00.000Z'),
      rawLog(LOG_B, '2026-12-10T09:11:00.000Z'),
    ];
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(fewer)
    );
    expect(result).toMatchObject({ status: 'incomplete', gaps: 1 });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.hourlyGaps).toEqual([
      { hourStart: '2026-12-10T09:00:00.000Z', minObservedEvents: 5, unrecoverable: true },
    ]);
    expect(cursor.hourlyThrough).toBe('2026-12-10T08:00:00.000Z');
    const enough = Array.from({ length: 5 }, (_, index) =>
      rawLog(
        `77777777-7777-4777-8777-${String(index).padStart(12, '0')}`,
        `2026-12-10T09:1${index}:00.000Z`
      )
    );
    const skipped = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(enough)
    );
    expect(skipped).toMatchObject({ status: 'incomplete', gaps: 1 });
    const afterSkip = await registry.readInfisicalAuditCursor();
    expect(afterSkip.hourlyGaps).toEqual(cursor.hourlyGaps);
    expect(afterSkip.hourlyThrough).toBe('2026-12-10T08:00:00.000Z');
  });

  it('keeps a daily gap when its repair returns fewer events than observed', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T11:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T11:00:00.000Z',
      hourlyAnchor: '2026-12-10T11:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: '2026-12-08T00:00:00.000Z',
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [],
      dailyGaps: [],
    });
    const START = Date.parse('2026-12-08T00:10:00.000Z');
    const fixture = Array.from({ length: 2000 }, (_, index) =>
      rawLog(
        `55555555-5555-4555-8555-${String(index).padStart(12, '0')}`,
        new Date(START + Math.floor((index * 56_000) / 2000)).toISOString()
      )
    );
    const first = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(fixture)
    );
    expect(first).toMatchObject({ status: 'incomplete', days: 2 });
    const seeded = await registry.readInfisicalAuditCursor();
    if (seeded.dailyGaps[0]?.failedHours[0] === undefined) throw new Error('missing daily gap');
    seeded.dailyGaps[0].failedHours[0].minObservedEvents = 5;
    await registry.writeInfisicalAuditCursor(seeded);
    const fewer = [
      rawLog(LOG_A, '2026-12-08T00:10:00.000Z'),
      rawLog(LOG_B, '2026-12-08T00:11:00.000Z'),
    ];
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(fewer)
    );
    expect(result).toMatchObject({ status: 'incomplete' });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.dailyGaps).toHaveLength(1);
    expect(cursor.dailyGaps[0]?.failedHours).toHaveLength(1);
    expect(cursor.dailyGaps[0]?.failedHours[0]).toMatchObject({
      hourStart: '2026-12-08T00:00:00.000Z',
      minObservedEvents: 5,
      unrecoverable: true,
    });
    expect(cursor.dailyGaps[0]?.failedHours[0]?.sampleEventIds).toHaveLength(32);
    expect(cursor.dailyThrough).toBeNull();
    expect(cursor.dailyScannedThrough).toBe('2026-12-09T00:00:00.000Z');
    const enough = Array.from({ length: 10 }, (_, index) =>
      rawLog(
        `88888888-8888-4888-8888-${String(index).padStart(12, '0')}`,
        new Date(Date.parse('2026-12-08T00:10:00.000Z') + index * 1000).toISOString()
      )
    );
    const skipped = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(enough)
    );
    expect(skipped).toMatchObject({ status: 'incomplete' });
    const afterSkip = await registry.readInfisicalAuditCursor();
    expect(afterSkip.dailyGaps[0]?.failedHours).toEqual(cursor.dailyGaps[0]?.failedHours);
    expect(afterSkip.dailyThrough).toBeNull();
  });

  it('resumes a paused daily repair from its pending part without refetching', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T11:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T11:00:00.000Z',
      hourlyAnchor: '2026-12-10T11:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: '2026-12-08T00:00:00.000Z',
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [],
      dailyGaps: [],
    });
    const START = Date.parse('2026-12-08T00:10:00.000Z');
    const fixture = Array.from({ length: 2000 }, (_, index) =>
      rawLog(
        `55555555-5555-4555-8555-${String(index).padStart(12, '0')}`,
        new Date(START + Math.floor((index * 56_000) / 2000)).toISOString()
      )
    );
    await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(fixture)
    );
    const recovery = fixture.map((log, index) => ({
      ...log,
      createdAt: new Date(Date.parse('2026-12-08T00:00:00.000Z') + index * 1700).toISOString(),
    }));
    const axiomDown = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'axiom.test') return new Response('down', { status: 503 });
      return rangeStub(recovery)(input, init);
    };
    await runInfisicalAuditExport(testEnv(TOKEN), new Date('2026-12-10T12:10:00.000Z'), axiomDown);
    const paused = await registry.readInfisicalAuditCursor();
    expect(paused.dailyRepair?.day).toBe('2026-12-08T00:00:00.000Z');
    expect(paused.dailyRepair?.hours['00']).toMatchObject({ events: 2000, posted: false });
    const requests: string[] = [];
    const healthyBase = rangeStub(recovery);
    const healthy = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      requests.push(input instanceof Request ? input.url : String(input));
      return healthyBase(input, init);
    };
    const resumed = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      healthy
    );
    expect(resumed).toMatchObject({ status: 'ok' });
    expect(requests[0]?.startsWith(AXIOM_URL)).toBe(true);
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.dailyRepair).toBeNull();
    expect(cursor.dailyGaps).toEqual([]);
    expect(cursor.dailyThrough).toBe('2026-12-09T00:00:00.000Z');
  });
  it('repairs a later hourly gap behind an earlier unrecoverable gap', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T08:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T11:00:00.000Z',
      hourlyAnchor: '2026-12-10T08:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: null,
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [
        { hourStart: '2026-12-10T09:00:00.000Z', minObservedEvents: 1, unrecoverable: true },
        { hourStart: '2026-12-10T10:00:00.000Z', minObservedEvents: 1 },
      ],
      dailyGaps: [],
    });
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub([rawLog(LOG_A, '2026-12-10T10:10:00.000Z')])
    );
    expect(result).toMatchObject({ status: 'incomplete', hours: 1, gaps: 1 });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.hourlyGaps).toEqual([
      { hourStart: '2026-12-10T09:00:00.000Z', minObservedEvents: 1, unrecoverable: true },
    ]);
    expect(cursor.hourlyThrough).toBe('2026-12-10T08:00:00.000Z');
    expect(cursor.hourlyScannedThrough).toBe('2026-12-10T11:00:00.000Z');
  });

  it('does not advance the daily scan when the gap ledger is at capacity', async () => {
    const registry = getRegistryDOStub(env);
    const fullLedger = Array.from({ length: 200 }, (_, index) => ({
      day: new Date(Date.parse('2025-01-01T00:00:00.000Z') + index * 86_400_000).toISOString(),
      manifestKey: '',
      manifestDigest: '',
      failedHours: [],
    }));
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T11:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T11:00:00.000Z',
      hourlyAnchor: '2026-12-10T11:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: '2026-12-08T00:00:00.000Z',
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [],
      dailyGaps: fullLedger,
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const START = Date.parse('2026-12-08T00:10:00.000Z');
    const fixture = Array.from({ length: 2000 }, (_, index) =>
      rawLog(
        `55555555-5555-4555-8555-${String(index).padStart(12, '0')}`,
        new Date(START + Math.floor((index * 56_000) / 2000)).toISOString()
      )
    );
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(fixture)
    );
    expect(result).toMatchObject({ status: 'incomplete', gaps: 200 });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.dailyGaps).toHaveLength(200);
    expect(cursor.dailyGaps.some(gap => gap.day === '2026-12-08T00:00:00.000Z')).toBe(false);
    expect(cursor.dailyScannedThrough).toBeNull();
    expect(cursor.dailyThrough).toBeNull();
    expect(
      logged.mock.calls.some(call =>
        String(call[0]).includes('"event":"infisical_audit.gap_capacity_reached"')
      )
    ).toBe(true);
    logged.mockRestore();
  });
  it('rejects a same-count retry whose event IDs differ from the sampled gap', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T08:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T11:00:00.000Z',
      hourlyAnchor: '2026-12-10T08:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: null,
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [
        {
          hourStart: '2026-12-10T09:00:00.000Z',
          minObservedEvents: 2,
          sampleEventIds: [LOG_A, LOG_B],
        },
      ],
      dailyGaps: [],
    });
    const different = [
      rawLog('33333333-3333-4333-8333-000000000001', '2026-12-10T09:10:00.000Z'),
      rawLog('33333333-3333-4333-8333-000000000002', '2026-12-10T09:11:00.000Z'),
    ];
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(different)
    );
    expect(result).toMatchObject({ status: 'incomplete', gaps: 1 });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.hourlyGaps).toEqual([
      {
        hourStart: '2026-12-10T09:00:00.000Z',
        minObservedEvents: 2,
        sampleEventIds: [LOG_A, LOG_B],
        unrecoverable: true,
      },
    ]);
    expect(cursor.hourlyThrough).toBe('2026-12-10T08:00:00.000Z');
    expect(
      logged.mock.calls.some(call =>
        String(call[0]).includes('"event":"infisical_audit.gap_unrecoverable"')
      )
    ).toBe(true);
    logged.mockRestore();
  });

  it('rotates hourly repair attempts so a stubborn gap does not starve later gaps', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T08:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T11:00:00.000Z',
      hourlyAnchor: '2026-12-10T08:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: null,
      axiomDigests: {},
      dailyProgress: null,
      dailyRepair: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [
        { hourStart: '2026-12-10T09:00:00.000Z', minObservedEvents: 1 },
        { hourStart: '2026-12-10T10:00:00.000Z', minObservedEvents: 1 },
      ],
      dailyGaps: [],
    });
    const START = Date.parse('2026-12-10T09:10:00.000Z');
    const stubborn = Array.from({ length: 2000 }, (_, index) =>
      rawLog(
        `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`,
        new Date(START + Math.floor((index * 56_000) / 2000)).toISOString()
      )
    );
    const firstNow = new Date('2026-12-10T12:10:00.000Z');
    await runInfisicalAuditExport(testEnv(TOKEN), firstNow, rangeStub(stubborn));
    const afterFirst = await registry.readInfisicalAuditCursor();
    expect(afterFirst.hourlyGaps).toHaveLength(2);
    expect(
      afterFirst.hourlyGaps.find(gap => gap.hourStart === '2026-12-10T09:00:00.000Z')?.lastAttemptAt
    ).toBe(firstNow.getTime());
    expect(
      afterFirst.hourlyGaps.find(gap => gap.hourStart === '2026-12-10T10:00:00.000Z')?.lastAttemptAt
    ).toBeUndefined();
    const second = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T13:10:00.000Z'),
      rangeStub([rawLog(LOG_A, '2026-12-10T10:10:00.000Z')])
    );
    expect(second).toMatchObject({ status: 'incomplete', gaps: 1 });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.hourlyGaps.map(gap => gap.hourStart)).toEqual(['2026-12-10T09:00:00.000Z']);
    expect(cursor.hourlyThrough).toBe('2026-12-10T08:00:00.000Z');
  });
});
