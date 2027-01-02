import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import {
  AXIOM_EVENTS_PER_POST,
  AXIOM_INGEST_CONCURRENCY,
  INFISICAL_AUDIT_EXPORT_PREFIXES,
  postAxiom,
  runInfisicalAuditExport,
} from '../src/infisical-audit-export';
import { getRegistryDOStub, type InfisicalAuditCursor } from '../src/dos/RegistryDO';
import * as archive from '../src/relay/archive';
import { gzipText, putImmutable } from '../src/relay/archive';
import {
  INFISICAL_AUDIT_ATTRIBUTE_FIELDS,
  INFISICAL_AUDIT_LOG_FIELDS,
  INFISICAL_AUDIT_MAX_WINDOW_BYTES,
  INFISICAL_AUDIT_TOKEN_SECRET,
  createFetchBudget,
  fetchInfisicalAuditWindow,
  infisicalAuditEvent,
  infisicalHourlyKey,
  infisicalJsonl,
  parseInfisicalJsonl,
  sanitizeInfisicalAuditLog,
  sha256Hex,
  type SanitizedInfisicalAuditLog,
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
  const timed = fixture.map(log => ({ log, at: Date.parse(log.createdAt) }));
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'axiom.test') {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as unknown[];
      return Response.json({ ingested: body.length, failed: 0 });
    }
    const start = Date.parse(url.searchParams.get('startDate') ?? '');
    const end = Date.parse(url.searchParams.get('endDate') ?? '');
    const offset = Number(url.searchParams.get('offset') ?? '0');
    const limit = Number(url.searchParams.get('limit') ?? '1000');
    const inRange = timed
      .filter(entry => entry.at >= start && entry.at < end)
      .map(entry => entry.log);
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
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as unknown[];
      return Response.json({ ingested: body.length, failed: 0 });
    }
    if (!url.startsWith(INFISICAL_URL)) return new Response('unexpected', { status: 500 });
    const parsed = new URL(url);
    const start = Date.parse(parsed.searchParams.get('startDate') ?? '');
    const end = Date.parse(parsed.searchParams.get('endDate') ?? '');
    const startParam = parsed.searchParams.get('startDate');
    const adjusted =
      startParam !== null && Number.isFinite(start) && Number.isFinite(end)
        ? logs.map(item => {
            if (typeof item !== 'object' || item === null || !('createdAt' in item)) return item;
            const at = Date.parse(String(item.createdAt));
            if (Number.isFinite(at) && at >= start && at <= end) return item;
            return { ...item, createdAt: startParam };
          })
        : logs;
    return Response.json({ auditLogs: adjusted });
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
    hourlyDeferredAttempts: 0,
    pendingHourly: null,
    hourlyGaps: [],
    dailyGaps: [],
    dailyGappedHours: [],
    hourlyProgress: null,
    hourlySliceGaps: [],
  });
}

const TOKEN = { [INFISICAL_AUDIT_TOKEN_SECRET]: 'read-only-token' };

function emptyCursor(): InfisicalAuditCursor {
  return {
    hourlyThrough: null,
    hourlyScannedThrough: null,
    hourlyAnchor: null,
    dailyThrough: null,
    dailyScannedThrough: null,
    dailyAnchor: null,
    axiomDigests: {},
    dailyProgress: null,
    hourlyDeferredAttempts: 0,
    pendingHourly: null,
    hourlyGaps: [],
    dailyGaps: [],
    dailyGappedHours: [],
    hourlyProgress: null,
    hourlySliceGaps: [],
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  throw new Error('condition not reached');
}

async function settleTasks(): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  await new Promise<void>(resolve => setTimeout(resolve, 0));
}

/** Sanitized logs whose CloudEvent mapping is observable through a lazy `eventType` getter. */
function trackedLogs(count: number): { logs: SanitizedInfisicalAuditLog[]; mapped: Set<string> } {
  const mapped = new Set<string>();
  const logs = Array.from({ length: count }, (_, index) => {
    const id = `cccccccc-cccc-4ccc-8ccc-${String(index).padStart(12, '0')}`;
    const sanitized = sanitizeInfisicalAuditLog(rawLog(id, '2026-12-08T09:10:00.000Z'));
    if (!sanitized.ok) throw new Error('expected a sanitized log');
    const log = sanitized.log;
    const eventType = log.eventType;
    let tracked = false;
    Object.defineProperty(log, 'eventType', {
      enumerable: true,
      configurable: true,
      get() {
        if (!tracked) {
          tracked = true;
          mapped.add(id);
        }
        return eventType;
      },
    });
    return log;
  });
  return { logs, mapped };
}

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
    expect(event.data.attributes).toEqual({
      eventType: 'login-identity-universal-auth-failed',
      eventClass: 'authentication',
      actorType: 'user',
      orgId: '00000000-0000-4000-8000-000000000001',
      projectId: 'project-1',
      projectName: 'Kilo',
      userAgentType: 'web',
    });
    expect(event.data.attributes).not.toHaveProperty('actorId');
    expect(event.data.attributes).not.toHaveProperty('id');
    expect(event.data.attributes).not.toHaveProperty('createdAt');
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

  it('does not enumerate unrelated metadata keys during sanitization', () => {
    const enumerations = { count: 0 };
    const tracked = (record: Record<string, unknown>) =>
      new Proxy(record, {
        ownKeys(target) {
          enumerations.count += 1;
          return Reflect.ownKeys(target);
        },
      });
    const sanitized = sanitizeInfisicalAuditLog(
      rawLog(LOG_A, '2026-12-08T09:10:00.000Z', {
        event: {
          type: 'get-secret',
          class: 'data-access',
          metadata: tracked({
            environment: 'prod',
            secretPath: '/db',
            secretKey: 'DATABASE_URL',
            secretVersion: 3,
            unrelated: 'ignored',
          }),
        },
        actor: {
          type: 'user',
          metadata: tracked({ userId: 'user-1', unrelated: 'ignored' }),
        },
      })
    );
    if (!sanitized.ok) throw new Error('expected a sanitized log');
    expect(sanitized.log).toMatchObject({
      environment: 'prod',
      secretPath: '/db',
      secretKey: 'DATABASE_URL',
      secretVersion: 3,
      actorId: 'user-1',
    });
    expect(enumerations.count).toBe(0);
  });

  it('treats non-object metadata as absent without throwing', () => {
    for (const metadata of [null, undefined, 'text', 7, ['a'], [1, 2]]) {
      const sanitized = sanitizeInfisicalAuditLog(
        rawLog(LOG_A, '2026-12-08T09:10:00.000Z', {
          event: { type: 'get-secret', class: 'data-access', metadata },
          actor: { type: 'user', metadata },
        })
      );
      if (!sanitized.ok) throw new Error('expected a sanitized log');
      expect(sanitized.log).toMatchObject({
        environment: null,
        secretPath: null,
        secretKey: null,
        secretVersion: null,
        actorId: null,
      });
    }
  });

  it('keeps sanitization and archive replay on the same field contract', () => {
    const sanitized = sanitizeInfisicalAuditLog(
      rawLog(LOG_A, '2026-12-08T09:10:00.000Z', {
        event: { type: 'x'.repeat(128), class: 'data-access' },
      })
    );
    if (!sanitized.ok) throw new Error('expected a sanitized log');
    expect(parseInfisicalJsonl(infisicalJsonl([sanitized.log]))).toEqual([sanitized.log]);
    expect(
      sanitizeInfisicalAuditLog(
        rawLog(LOG_A, '2026-12-08T09:10:00.000Z', {
          event: { type: 'x'.repeat(129), class: 'data-access' },
        })
      )
    ).toEqual({ ok: false, reason: 'required_field' });
    expect(() =>
      parseInfisicalJsonl(`${JSON.stringify({ ...sanitized.log, eventType: 'x'.repeat(129) })}\n`)
    ).toThrow();
    const unsafeVersion = Number.MAX_SAFE_INTEGER + 1;
    const versionSanitized = sanitizeInfisicalAuditLog(
      rawLog(LOG_A, '2026-12-08T09:10:00.000Z', {
        event: {
          type: 'get-secret',
          class: 'data-access',
          metadata: { secretVersion: unsafeVersion },
        },
      })
    );
    if (!versionSanitized.ok) throw new Error('expected a sanitized log');
    expect(versionSanitized.log.secretVersion).toBeNull();
    expect(() =>
      parseInfisicalJsonl(`${JSON.stringify({ ...sanitized.log, secretVersion: unsafeVersion })}\n`)
    ).toThrow();
    expect(INFISICAL_AUDIT_LOG_FIELDS).toEqual([
      'id',
      'createdAt',
      'eventType',
      'eventClass',
      'actorType',
      'actorId',
      'orgId',
      'projectId',
      'projectName',
      'userAgentType',
      'environment',
      'secretPath',
      'secretKey',
      'secretVersion',
    ]);
    expect(INFISICAL_AUDIT_ATTRIBUTE_FIELDS).toEqual([
      'eventType',
      'eventClass',
      'actorType',
      'orgId',
      'projectId',
      'projectName',
      'userAgentType',
      'environment',
      'secretPath',
      'secretKey',
      'secretVersion',
    ]);
    const full = sanitizeInfisicalAuditLog(rawLog(LOG_B, '2026-12-08T09:10:00.000Z'));
    if (!full.ok) throw new Error('expected a fully populated sanitized log');
    expect(Object.keys(infisicalAuditEvent(full.log, 'production').data.attributes)).toEqual(
      INFISICAL_AUDIT_ATTRIBUTE_FIELDS
    );
    expect(
      parseInfisicalJsonl(`${JSON.stringify({ ...sanitized.log, ipAddress: '203.0.113.9' })}\n`)
    ).toEqual([sanitized.log]);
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

  it('encodes each archived JSONL body and manifest once per write', async () => {
    const original = TextEncoder.prototype.encode;
    const encoded: string[] = [];
    const spy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (
      this: TextEncoder,
      input = ''
    ) {
      encoded.push(input);
      return original.call(this, input);
    });
    try {
      await resetCursor();
      const result = await runInfisicalAuditExport(
        testEnv(TOKEN),
        new Date('2026-12-08T10:10:00.000Z'),
        rangeStub([
          rawLog(LOG_A, '2026-12-08T09:10:00.000Z'),
          rawLog(LOG_A, '2026-12-07T09:10:00.000Z'),
        ])
      );
      expect(result).toMatchObject({ status: 'ok', hours: 1, days: 2 });
      // The hourly archive and the daily part with the same event each encode their JSONL once.
      expect(encoded.filter(text => text.includes(LOG_A))).toHaveLength(2);
      const dayManifests = encoded.filter(text => text.startsWith('{"day":'));
      expect(dayManifests).toHaveLength(2);
      expect(new Set(dayManifests).size).toBe(2);

      await resetCursor();
      const registry = getRegistryDOStub(env);
      const cursor = await registry.readInfisicalAuditCursor();
      const hour = '2026-12-08T09:00:00.000Z';
      cursor.hourlyAnchor = hour;
      cursor.hourlyProgress = {
        hourStart: hour,
        slices: Object.fromEntries(
          Array.from({ length: 12 }, (_, index) => {
            const label = String(index * 5).padStart(2, '0');
            return [
              label,
              { key: `fixture-slice-${label}`, digest: 'a'.repeat(64), events: 0, posted: true },
            ];
          })
        ),
        gaps: [],
      };
      await registry.writeInfisicalAuditCursor(cursor);
      encoded.length = 0;
      const sliced = await runInfisicalAuditExport(
        testEnv(TOKEN),
        new Date('2026-12-08T10:10:00.000Z'),
        rangeStub([])
      );
      expect(sliced).toMatchObject({ status: 'ok', hours: 1 });
      const hourManifests = encoded.filter(
        text => text.startsWith('{"hour":') && text.includes('"slices"')
      );
      expect(hourManifests).toHaveLength(1);
      expect(new Set(hourManifests).size).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('replays an hourly archive after repeated partial Axiom receipts without writing new R2 objects', async () => {
    await resetCursor();
    const logs = [rawLog(LOG_B, '2026-12-08T11:10:00.000Z')];
    const healthy = rangeStub(logs);
    const partial: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'axiom.test') return Response.json({ ingested: 0, failed: 1 });
      return healthy(input, init);
    };
    const registry = getRegistryDOStub(env);
    const now = new Date('2026-12-08T12:10:00.000Z');
    for (let run = 0; run < 4; run++) {
      expect(await runInfisicalAuditExport(testEnv(TOKEN), now, partial)).toMatchObject({
        status: 'failed',
      });
      expect(await registry.readInfisicalAuditCursor()).toMatchObject({
        hourlyThrough: null,
        hourlyGaps: [],
        pendingHourly: { hourStart: '2026-12-08T11:00:00.000Z' },
      });
    }

    const retried = await runInfisicalAuditExport(testEnv(TOKEN), now, healthy);
    expect(retried).toMatchObject({ status: 'ok', hours: 1 });
    const after = await getRegistryDOStub(env).readInfisicalAuditCursor();
    expect(after.hourlyThrough).toBe('2026-12-08T11:00:00.000Z');
    // The R2 write is content-addressed, so the retry found the same object.
    const hourly = await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.hourly);
    expect(hourly.filter(key => key.includes('2026-12-08T11'))).toHaveLength(1);
  });

  it.each(['hourly', 'daily'])(
    'exports a %s window after repeated temporary Infisical failures',
    async lane => {
      await resetCursor();
      const registry = getRegistryDOStub(env);
      const now = new Date('2026-12-19T01:10:00.000Z');
      const hour = lane === 'hourly' ? '2026-12-19T00:00:00.000Z' : '2026-12-18T00:00:00.000Z';
      const cursor = await registry.readInfisicalAuditCursor();
      cursor.hourlyAnchor = '2026-12-19T00:00:00.000Z';
      cursor.dailyAnchor = '2026-12-18T00:00:00.000Z';
      await registry.writeInfisicalAuditCursor(cursor);
      const healthy = rangeStub([rawLog(LOG_A, hour)]);
      const temporaryFailure: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.searchParams.get('startDate') === hour) return new Response(null, { status: 503 });
        return healthy(input, init);
      };
      for (let run = 0; run < 4; run++) {
        expect(await runInfisicalAuditExport(testEnv(TOKEN), now, temporaryFailure)).toMatchObject({
          status: 'failed',
        });
        expect(await registry.readInfisicalAuditCursor()).toMatchObject({
          hourlyGaps: [],
          dailyGappedHours: [],
        });
      }
      expect(await runInfisicalAuditExport(testEnv(TOKEN), now, healthy)).toMatchObject({
        status: 'ok',
        ...(lane === 'hourly' ? { hours: 1 } : { days: 1 }),
      });
      const recovered = await registry.readInfisicalAuditCursor();
      expect(lane === 'hourly' ? recovered.hourlyThrough : recovered.dailyThrough).toBe(hour);
    }
  );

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
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as unknown[];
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

  it('pages a 1500-event minute by offset at the floor and archives it completely', async () => {
    await resetCursor();
    const START = Date.parse('2026-12-08T13:10:00.000Z');
    // Every event inside one minute: no time split can shrink it under one page.
    const fixture = Array.from({ length: 1500 }, (_, index) =>
      rawLog(
        `88888888-8888-4888-8888-${String(index).padStart(12, '0')}`,
        new Date(START + Math.floor((index * 56_000) / 1500)).toISOString()
      )
    );
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-08T14:10:00.000Z'),
      rangeStub(fixture)
    );
    expect(result).toMatchObject({ status: 'ok', hours: 1 });
    const hourly = await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.hourly);
    const object = await env.AUDIT_ARCHIVE.get(
      hourly.find(key => key.includes('/2026-12-08T13-')) ?? ''
    );
    if (object === null) throw new Error('missing dense-minute archive');
    const text = await new Response(
      object.body.pipeThrough(new DecompressionStream('gzip'))
    ).text();
    expect(text.trim().split('\n')).toHaveLength(1500);
    const cursor = await getRegistryDOStub(env).readInfisicalAuditCursor();
    expect(cursor.hourlyGaps).toEqual([]);
    expect(cursor.hourlySliceGaps).toEqual([]);
  });

  it('does not split a range after the cumulative window byte budget is exhausted', async () => {
    const START = Date.parse('2026-12-08T13:00:00.000Z');
    const mid = START + 120_000;
    const control = String.fromCharCode(0);
    // Max-length fields make each sanitized line large enough to exhaust the window budget
    // with a few thousand events while staying far below the per-range event cap.
    const bloated = {
      projectName: control.repeat(256),
      event: {
        type: control.repeat(128),
        class: 'data-access',
        metadata: {
          environment: control.repeat(64),
          secretPath: control.repeat(512),
          secretKey: control.repeat(256),
          secretVersion: 3,
        },
      },
      actor: { type: control.repeat(64), metadata: { userId: 'user-1' } },
    };
    const template = sanitizeInfisicalAuditLog(
      rawLog(LOG_A, new Date(START + 30_000).toISOString(), bloated)
    );
    if (!template.ok) throw new Error('expected a sanitized log');
    const lineBytes = new TextEncoder().encode(JSON.stringify(template.log)).byteLength + 1;
    const leftCount = Math.floor((INFISICAL_AUDIT_MAX_WINDOW_BYTES - 1) / lineBytes);
    const fixture = [
      ...Array.from({ length: leftCount }, (_, index) =>
        rawLog(
          `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
          new Date(START + 30_000).toISOString(),
          bloated
        )
      ),
      rawLog('00000000-0000-4000-8000-00000000ffff', new Date(mid + 60_000).toISOString(), bloated),
    ];
    const requests: { start: number; end: number }[] = [];
    const http = async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const start = Date.parse(url.searchParams.get('startDate') ?? '');
      const end = Date.parse(url.searchParams.get('endDate') ?? '');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '1000');
      requests.push({ start, end });
      const inRange = fixture.filter(log => {
        const at = Date.parse(log.createdAt);
        return at >= start && at < end;
      });
      return Response.json({ auditLogs: inRange.slice(offset, offset + limit) });
    };

    await expect(
      fetchInfisicalAuditWindow(
        'https://infisical.test',
        'token',
        new Date(START),
        new Date(START + 240_000),
        http,
        createFetchBudget(100)
      )
    ).rejects.toMatchObject({ name: 'InfisicalAuditFetchError', stage: 'size' });
    const rightRangeRequests = requests.filter(request => request.start >= mid);
    expect(rightRangeRequests).toHaveLength(1);
    expect(rightRangeRequests[0]).toMatchObject({
      start: mid,
      end: START + 240_000,
    });
  }, 30_000);

  it('resumes a dense hour across runs within each 100-request budget', async () => {
    await resetCursor();
    const DENSE_START = Date.parse('2026-12-09T13:00:00.000Z');
    const PER_SECOND = 25;
    const SECONDS = 30 * 60;
    const TOTAL = PER_SECOND * SECONDS;
    // 1500 events in each of the hour's first 30 minutes, generated per request segment:
    // a whole-hour walk needs far more than one run's 100 requests.
    let axiomEvents = 0;
    const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'axiom.test') {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as unknown[];
        axiomEvents += body.length;
        return Response.json({ ingested: body.length, failed: 0 });
      }
      const start = Date.parse(url.searchParams.get('startDate') ?? '');
      const end = Date.parse(url.searchParams.get('endDate') ?? '');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '1000');
      const first = Math.max(0, Math.ceil((start - DENSE_START) / 1000)) * PER_SECOND;
      const last =
        Math.min(SECONDS, Math.max(0, Math.ceil((end - DENSE_START) / 1000))) * PER_SECOND;
      const logs: ReturnType<typeof rawLog>[] = [];
      for (let index = first + offset; index < Math.min(last, first + offset + limit); index++) {
        logs.push(
          rawLog(
            `77777777-7777-4777-8777-${String(index).padStart(12, '0')}`,
            new Date(DENSE_START + Math.floor(index / PER_SECOND) * 1000).toISOString()
          )
        );
      }
      return Response.json({ auditLogs: logs });
    };
    const now = new Date('2026-12-09T14:10:00.000Z');
    let result = await runInfisicalAuditExport(testEnv(TOKEN), now, impl);
    expect(result).toMatchObject({ status: 'ok', hours: 0, deferred: true });
    const midCursor = await getRegistryDOStub(env).readInfisicalAuditCursor();
    expect(midCursor.hourlyProgress?.hourStart).toBe('2026-12-09T13:00:00.000Z');
    for (let run = 0; run < 6 && !(result.status === 'ok' && !result.deferred); run++) {
      result = await runInfisicalAuditExport(testEnv(TOKEN), now, impl);
    }
    expect(result).toMatchObject({ status: 'ok', hours: 1, deferred: false });
    const cursor = await getRegistryDOStub(env).readInfisicalAuditCursor();
    expect(cursor.hourlyProgress).toBeNull();
    expect(cursor.hourlyThrough).toBe('2026-12-09T13:00:00.000Z');
    expect(cursor.hourlyGaps).toEqual([]);
    // Every event was forwarded slice by slice, exactly once across all runs.
    expect(axiomEvents).toBe(TOTAL);
    const hourly = await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.hourly);
    const manifest = await env.AUDIT_ARCHIVE.get(
      hourly.find(key => key.includes('/2026-12-09T13-manifest-')) ?? ''
    );
    if (manifest === null) throw new Error('missing dense-hour manifest');
    const parsed = JSON.parse(await new Response(manifest.body).text()) as {
      slices: { events: number }[];
      gaps: string[];
    };
    expect(parsed.gaps).toEqual([]);
    expect(parsed.slices.reduce((sum, slice) => sum + slice.events, 0)).toBe(TOTAL);
    let lines = 0;
    for (const key of await listObjectKeys('infisical-audit/hourly-slices/2026-12-09T13/')) {
      const object = await env.AUDIT_ARCHIVE.get(key);
      if (object === null) throw new Error(`missing slice ${key}`);
      const text = await new Response(
        object.body.pipeThrough(new DecompressionStream('gzip'))
      ).text();
      if (text.trim() !== '') lines += text.trim().split('\n').length;
    }
    expect(lines).toBe(TOTAL);
  }, 120_000);

  it('records an unexportable slice as a durable gap, archives the rest of its hour, and keeps later hours moving', async () => {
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
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [],
      dailyGaps: [],
      dailyGappedHours: [],
      hourlyProgress: null,
      hourlySliceGaps: [],
    });

    // One log too large for any page inside the 09:10 slice, and a healthy log in the 09:20
    // slice: only the 09:10 slice gaps; the rest of the hour still archives.
    const fixture = [
      rawLog('44444444-4444-4444-8444-444444444444', '2026-12-10T09:10:00.000Z', {
        userAgent: 'x'.repeat(5_000_000),
      }),
      rawLog(LOG_A, '2026-12-10T09:20:00.000Z'),
    ];
    const reply = rangeStub(fixture);
    const limits: string[] = [];
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === 'infisical.test') limits.push(url.searchParams.get('limit') ?? '');
        return reply(input, init);
      }
    );
    expect(result).toMatchObject({ status: 'incomplete', hours: 3, gaps: 1 });
    expect(limits).toContain('1');
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.hourlyGaps).toEqual(['2026-12-10T09:00:00.000Z']);
    expect(cursor.hourlySliceGaps).toEqual(['2026-12-10T09:10:00.000Z']);
    expect(cursor.hourlyProgress).toBeNull();
    // Delivery stays behind the gap; the scan cursor advances past it.
    expect(cursor.hourlyThrough).toBe('2026-12-10T08:00:00.000Z');
    expect(cursor.hourlyScannedThrough).toBe('2026-12-10T11:00:00.000Z');
    const hourly = await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.hourly);
    expect(hourly.some(key => key.includes('/2026-12-10T10-'))).toBe(true);
    expect(hourly.some(key => key.includes('/2026-12-10T11-'))).toBe(true);
    const manifest = await env.AUDIT_ARCHIVE.get(
      hourly.find(key => key.includes('/2026-12-10T09-manifest-')) ?? ''
    );
    if (manifest === null) throw new Error('missing partially archived hour manifest');
    const parsed = JSON.parse(await new Response(manifest.body).text()) as { gaps: string[] };
    expect(parsed.gaps).toEqual(['2026-12-10T09:10:00.000Z']);
    let sliceText = '';
    for (const key of await listObjectKeys('infisical-audit/hourly-slices/2026-12-10T09/')) {
      const object = await env.AUDIT_ARCHIVE.get(key);
      if (object === null) continue;
      sliceText += await new Response(
        object.body.pipeThrough(new DecompressionStream('gzip'))
      ).text();
    }
    expect(sliceText).toContain(LOG_A);
    expect(sliceText).not.toContain('44444444-4444-4444-8444-444444444444');
  });

  it('delivers slices totaling over 32 MiB expanded directly, without a whole-hour merge or gap', async () => {
    await resetCursor();
    const DENSE_START = Date.parse('2026-12-11T13:00:00.000Z');
    const PER_SECOND = 25;
    const SECONDS = 30 * 60;
    const TOTAL = PER_SECOND * SECONDS;
    const padded = (index: number) =>
      rawLog(
        `99999999-9999-4999-8999-${String(index).padStart(12, '0')}`,
        new Date(DENSE_START + Math.floor(index / PER_SECOND) * 1000).toISOString(),
        {
          projectName: 'p'.repeat(256),
          event: {
            type: 'get-secret',
            class: 'data-access',
            metadata: {
              environment: 'prod',
              secretPath: `/${'x'.repeat(511)}`,
              secretKey: 'K'.repeat(256),
              secretVersion: 3,
            },
          },
        }
      );
    let axiomEvents = 0;
    const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'axiom.test') {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as unknown[];
        axiomEvents += body.length;
        return Response.json({ ingested: body.length, failed: 0 });
      }
      const start = Date.parse(url.searchParams.get('startDate') ?? '');
      const end = Date.parse(url.searchParams.get('endDate') ?? '');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '1000');
      const first = Math.max(0, Math.ceil((start - DENSE_START) / 1000)) * PER_SECOND;
      const last =
        Math.min(SECONDS, Math.max(0, Math.ceil((end - DENSE_START) / 1000))) * PER_SECOND;
      const logs: ReturnType<typeof rawLog>[] = [];
      for (let index = first + offset; index < Math.min(last, first + offset + limit); index++) {
        logs.push(padded(index));
      }
      return Response.json({ auditLogs: logs });
    };
    const now = new Date('2026-12-11T14:10:00.000Z');
    let result = await runInfisicalAuditExport(testEnv(TOKEN), now, impl);
    for (let run = 0; run < 8 && !(result.status === 'ok' && !result.deferred); run++) {
      result = await runInfisicalAuditExport(testEnv(TOKEN), now, impl);
    }
    expect(result).toMatchObject({ status: 'ok', hours: 1, deferred: false });
    expect(axiomEvents).toBe(TOTAL);
    const cursor = await getRegistryDOStub(env).readInfisicalAuditCursor();
    expect(cursor.hourlyGaps).toEqual([]);
    expect(cursor.hourlySliceGaps).toEqual([]);
    let expanded = 0;
    let lines = 0;
    for (const key of await listObjectKeys('infisical-audit/hourly-slices/2026-12-11T13/')) {
      const object = await env.AUDIT_ARCHIVE.get(key);
      if (object === null) throw new Error(`missing slice ${key}`);
      const text = await new Response(
        object.body.pipeThrough(new DecompressionStream('gzip'))
      ).text();
      expanded += new TextEncoder().encode(text).byteLength;
      if (text.trim() !== '') lines += text.trim().split('\n').length;
    }
    expect(lines).toBe(TOTAL);
    expect(expanded).toBeGreaterThan(32 * 1024 * 1024);
  }, 180_000);

  it('reconciles a dense hour on the daily stream across runs in bounded runs', async () => {
    await resetCursor();
    const DENSE_START = Date.parse('2026-12-08T00:00:00.000Z');
    const PER_SECOND = 25;
    const SECONDS = 30 * 60;
    const TOTAL = PER_SECOND * SECONDS;
    let axiomEvents = 0;
    const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'axiom.test') {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as unknown[];
        axiomEvents += body.length;
        return Response.json({ ingested: body.length, failed: 0 });
      }
      const start = Date.parse(url.searchParams.get('startDate') ?? '');
      const end = Date.parse(url.searchParams.get('endDate') ?? '');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '1000');
      const first = Math.max(0, Math.ceil((start - DENSE_START) / 1000)) * PER_SECOND;
      const last =
        Math.min(SECONDS, Math.max(0, Math.ceil((end - DENSE_START) / 1000))) * PER_SECOND;
      const logs: ReturnType<typeof rawLog>[] = [];
      for (let index = first + offset; index < Math.min(last, first + offset + limit); index++) {
        logs.push(
          rawLog(
            `66666666-6666-4666-8666-${String(index).padStart(12, '0')}`,
            new Date(DENSE_START + Math.floor(index / PER_SECOND) * 1000).toISOString()
          )
        );
      }
      return Response.json({ auditLogs: logs });
    };
    const now = new Date('2026-12-10T12:10:00.000Z');
    const registry = getRegistryDOStub(env);
    let runs = 0;
    let cursor = await registry.readInfisicalAuditCursor();
    while (cursor.dailyThrough !== '2026-12-09T00:00:00.000Z' && runs < 8) {
      const result = await runInfisicalAuditExport(testEnv(TOKEN), now, impl);
      expect(result.status).not.toBe('failed');
      runs++;
      cursor = await registry.readInfisicalAuditCursor();
    }
    expect(runs).toBeLessThan(8);
    expect(cursor.dailyThrough).toBe('2026-12-09T00:00:00.000Z');
    expect(cursor.dailyGaps).toEqual([]);
    expect(cursor.dailyProgress).toBeNull();
    expect(axiomEvents).toBe(TOTAL);
    const daily = await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.daily);
    expect(daily.some(key => key.includes('/2026-12-08/manifest-'))).toBe(true);
    expect(daily.some(key => key.includes('/2026-12-08/hour-00-manifest-'))).toBe(true);
  }, 180_000);

  it('assembles canonical JSONL once and accounts for multi-byte UTF-8 bytes without per-log encoders', async () => {
    const START = Date.parse('2026-12-08T13:10:00.000Z');
    const raws = [
      rawLog('cccccccc-cccc-4ccc-8ccc-cccccccccccc', new Date(START + 2000).toISOString(), {
        projectName: 'caf\u00e9',
      }),
      rawLog('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', new Date(START).toISOString(), {
        projectName: '\u03c0\u20ac',
      }),
      rawLog('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', new Date(START + 1000).toISOString(), {
        projectName: 'wave \u{1f300}',
      }),
    ];
    const body = new TextEncoder().encode(JSON.stringify({ auditLogs: raws }));
    const http = async (): Promise<Response> =>
      new Response(body, { headers: { 'content-type': 'application/json' } });
    const OriginalTextEncoder = TextEncoder;
    let constructions = 0;
    class CountingTextEncoder extends OriginalTextEncoder {
      constructor() {
        super();
        constructions += 1;
      }
    }
    const stringify = vi.spyOn(JSON, 'stringify');
    vi.stubGlobal('TextEncoder', CountingTextEncoder);
    try {
      const fetched = await fetchInfisicalAuditWindow(
        'https://infisical.test',
        'token',
        new Date(START),
        new Date(START + 60_000),
        http,
        createFetchBudget(10)
      );
      const stringifyCalls = stringify.mock.calls.length;
      const encoderConstructions = constructions;
      vi.unstubAllGlobals();
      stringify.mockRestore();
      expect(fetched.jsonl).toBe(infisicalJsonl(fetched.logs));
      expect(fetched.logs.map(log => log.id)).toEqual([
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      ]);
      expect(fetched.bytes).toBe(new OriginalTextEncoder().encode(fetched.jsonl).byteLength);
      expect(encoderConstructions).toBe(0);
      expect(stringifyCalls).toBe(raws.length);
    } finally {
      vi.unstubAllGlobals();
      stringify.mockRestore();
    }
  });

  it('reads a single short page at the floor in one request and defers on cross-page duplicates', async () => {
    const START = Date.parse('2026-12-08T13:10:00.000Z');
    const few = Array.from({ length: 10 }, (_, index) =>
      rawLog(
        `12121212-1212-4121-8121-${String(index).padStart(12, '0')}`,
        new Date(START + index * 1000).toISOString()
      )
    );
    let requests = 0;
    const counting = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      requests++;
      return rangeStub(few)(input, init);
    };
    const single = await fetchInfisicalAuditWindow(
      'https://infisical.test',
      'token',
      new Date(START),
      new Date(START + 60_000),
      counting,
      createFetchBudget(50)
    );
    expect(single.logs).toHaveLength(10);
    expect(requests).toBe(1);

    const many = Array.from({ length: 1500 }, (_, index) =>
      rawLog(
        `34343434-3434-4343-8343-${String(index).padStart(12, '0')}`,
        new Date(START + Math.floor((index * 56_000) / 1500)).toISOString()
      )
    );
    const shifting = async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const from = offset === 0 ? 0 : offset === 1000 ? 500 : 1500;
      return Response.json({ auditLogs: many.slice(from, from + 1000) });
    };
    await expect(
      fetchInfisicalAuditWindow(
        'https://infisical.test',
        'token',
        new Date(START),
        new Date(START + 60_000),
        shifting,
        createFetchBudget(50)
      )
    ).rejects.toMatchObject({ stage: 'budget' });
  });

  it('advances the hour boundary in the write that clears finalized slice progress', async () => {
    await resetCursor();
    const registry = getRegistryDOStub(env);
    const cursor = await registry.readInfisicalAuditCursor();
    const hour = '2026-12-18T00:00:00.000Z';
    cursor.hourlyAnchor = hour;
    cursor.dailyAnchor = hour;
    cursor.hourlyProgress = { hourStart: hour, slices: {}, gaps: [] };
    await registry.writeInfisicalAuditCursor(cursor);

    const stub = new Proxy(registry, {
      get(target, key, receiver) {
        if (key === 'readInfisicalAuditCursor') return () => target.readInfisicalAuditCursor();
        if (key === 'writeInfisicalAuditCursor') {
          return async (next: InfisicalAuditCursor) => {
            await target.writeInfisicalAuditCursor(next);
            if (next.hourlyProgress === null) throw new Error('checkpoint reply lost');
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const registryBinding = new Proxy(env.AUDIT_REGISTRY, {
      get(target, key, receiver) {
        return key === 'getByName' ? () => stub : Reflect.get(target, key, receiver);
      },
    });
    expect(
      await runInfisicalAuditExport(
        { ...testEnv(TOKEN), AUDIT_REGISTRY: registryBinding },
        new Date('2026-12-18T01:10:00.000Z'),
        rangeStub([])
      )
    ).toMatchObject({ status: 'failed' });
    expect(await registry.readInfisicalAuditCursor()).toMatchObject({
      hourlyProgress: null,
      hourlyScannedThrough: hour,
      hourlyThrough: hour,
    });
  });

  it('archives a dense minute after halving the byte-limited page size', async () => {
    await resetCursor();
    const at = '2026-12-16T00:00:05.000Z';
    const rawAgent = 'x'.repeat(16 * 1024);
    const fixture = Array.from({ length: 300 }, (_, index) =>
      rawLog(`11111111-1111-4111-8111-${String(index).padStart(12, '0')}`, at, {
        userAgent: rawAgent,
      })
    );
    const reply = rangeStub(fixture);
    const limits: string[] = [];
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-16T01:10:00.000Z'),
      async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === 'infisical.test') limits.push(url.searchParams.get('limit') ?? '');
        return reply(input, init);
      }
    );
    expect(result).toMatchObject({ status: 'ok', hours: 1 });
    expect(limits).toContain('250');
    const keys = await listObjectKeys(`${INFISICAL_AUDIT_EXPORT_PREFIXES.hourly}2026-12-16T00-`);
    const object = await env.AUDIT_ARCHIVE.get(keys[0] ?? '');
    if (object === null) throw new Error('missing archive for the dense minute');
    const text = await new Response(
      object.body.pipeThrough(new DecompressionStream('gzip'))
    ).text();
    expect(text.trim().split('\n')).toHaveLength(300);
  });

  it.each(['healthy', 'new gap', 'checkpointed gap'])(
    'handles a %s sliced hour with a full gap ledger',
    async scenario => {
      await resetCursor();
      const registry = getRegistryDOStub(env);
      const cursor = await registry.readInfisicalAuditCursor();
      const hour = '2026-12-18T00:00:00.000Z';
      cursor.hourlyAnchor = hour;
      cursor.dailyAnchor = hour;
      cursor.hourlyGaps = Array.from({ length: 200 }, (_, index) =>
        new Date(Date.parse(hour) - (index + 1) * 3_600_000).toISOString()
      );
      const gaps = scenario === 'checkpointed gap' ? [hour] : [];
      cursor.hourlyProgress = { hourStart: hour, slices: {}, gaps };
      await registry.writeInfisicalAuditCursor(cursor);

      const http = vi.fn(rangeStub(scenario === 'new gap' ? [rawLog(LOG_A, hour)] : []));
      const gzip = archive.gzipBytes;
      const compress = vi
        .spyOn(archive, 'gzipBytes')
        .mockImplementation(async bytes =>
          new TextDecoder().decode(bytes).includes(LOG_A)
            ? new Uint8Array(8 * 1024 * 1024 + 1)
            : gzip(bytes)
        );
      try {
        const result = await runInfisicalAuditExport(
          testEnv(TOKEN),
          new Date('2026-12-18T01:10:00.000Z'),
          http
        );
        const healthy = scenario === 'healthy';
        expect(result).toMatchObject({ status: 'incomplete', hours: healthy ? 1 : 0 });
        const saved = await registry.readInfisicalAuditCursor();
        expect(saved.hourlyGaps).toEqual(cursor.hourlyGaps);
        expect(saved.hourlyProgress).toEqual(healthy ? null : cursor.hourlyProgress);
        expect(saved.hourlyScannedThrough).toBe(healthy ? hour : null);
        if (scenario === 'checkpointed gap') expect(http).not.toHaveBeenCalled();
        if (scenario === 'new gap') expect(http).toHaveBeenCalledTimes(1);
      } finally {
        compress.mockRestore();
      }
    }
  );

  it('persists the daily deferral reset when finalizing the last day', async () => {
    await resetCursor();
    const registry = getRegistryDOStub(env);
    const cursor = await registry.readInfisicalAuditCursor();
    const day = '2026-12-17T00:00:00.000Z';
    cursor.hourlyAnchor = '2026-12-18T01:00:00.000Z';
    cursor.dailyAnchor = day;
    cursor.dailyDeferredAttempts = 2;
    cursor.dailyProgress = {
      day,
      hours: {},
      gaps: Array.from({ length: 24 }, (_, index) =>
        new Date(Date.parse(day) + index * 3_600_000).toISOString()
      ),
    };
    await registry.writeInfisicalAuditCursor(cursor);

    expect(
      await runInfisicalAuditExport(
        testEnv(TOKEN),
        new Date('2026-12-18T01:10:00.000Z'),
        rangeStub([])
      )
    ).toMatchObject({ status: 'incomplete', days: 1 });
    expect(await registry.readInfisicalAuditCursor()).toMatchObject({
      dailyProgress: null,
      dailyDeferredAttempts: 0,
    });
  });

  it.each(['new', 'checkpointed'])(
    'rolls back daily delivery for a %s slice gap before fetching the next slice',
    async scenario => {
      await resetCursor();
      const registry = getRegistryDOStub(env);
      const cursor = await registry.readInfisicalAuditCursor();
      const day = '2026-12-15T00:00:00.000Z';
      const previousDay = '2026-12-14T00:00:00.000Z';
      cursor.hourlyAnchor = '2026-12-16T01:00:00.000Z';
      cursor.dailyAnchor = previousDay;
      cursor.dailyScannedThrough = day;
      cursor.dailyThrough = day;
      cursor.dailyProgress = {
        day,
        hours: {},
        gaps: [],
        hourSlices: {
          '00': { hourStart: day, slices: {}, gaps: scenario === 'checkpointed' ? [day] : [] },
        },
      };
      await registry.writeInfisicalAuditCursor(cursor);

      const at = Date.parse(day) + 305_000;
      const laterRows = Array.from({ length: 1000 }, (_, index) =>
        rawLog(
          `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`,
          new Date(at).toISOString()
        )
      );
      const gzip = archive.gzipBytes;
      const compress = vi
        .spyOn(archive, 'gzipBytes')
        .mockImplementation(async bytes =>
          new TextDecoder().decode(bytes).includes(LOG_A)
            ? new Uint8Array(8 * 1024 * 1024 + 1)
            : gzip(bytes)
        );
      let beforeLaterSlice: InfisicalAuditCursor | undefined;
      try {
        const result = await runInfisicalAuditExport(
          testEnv(TOKEN),
          new Date('2026-12-16T01:10:00.000Z'),
          async input => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const from = Date.parse(url.searchParams.get('startDate') ?? '');
            const to = Date.parse(url.searchParams.get('endDate') ?? '');
            if (from === Date.parse(day)) return Response.json({ auditLogs: [rawLog(LOG_A, day)] });
            beforeLaterSlice ??= await registry.readInfisicalAuditCursor();
            const offset = url.searchParams.get('offset');
            return Response.json({
              auditLogs:
                from <= at && at < to ? (offset === '0' ? laterRows : laterRows.slice(-1)) : [],
            });
          }
        );
        expect(result).toMatchObject({ status: 'incomplete', days: 0, gaps: 1 });
        expect(beforeLaterSlice).toMatchObject({
          dailyThrough: previousDay,
          dailyScannedThrough: day,
          dailyProgress: { gaps: [], hourSlices: { '00': { gaps: [day] } } },
        });
      } finally {
        compress.mockRestore();
      }
    }
  );

  it.each([
    ['hourly', false],
    ['daily', false],
    ['hourly', true],
    ['daily', true],
  ] as const)(
    'records the stalled %s hour as a gap after repeated budget deferrals (checkpointed gap: %s)',
    async (lane, withGap) => {
      await resetCursor();
      const registry = getRegistryDOStub(env);
      const cursor = await registry.readInfisicalAuditCursor();
      const hour = lane === 'hourly' ? '2026-12-16T00:00:00.000Z' : '2026-12-15T00:00:00.000Z';
      const sliced = { hourStart: hour, slices: {}, gaps: withGap ? [hour] : [] };
      if (lane === 'hourly') {
        cursor.hourlyAnchor = hour;
        cursor.hourlyProgress = sliced;
      } else {
        cursor.dailyAnchor = hour;
        cursor.dailyProgress = { day: hour, hours: {}, gaps: [], hourSlices: { '00': sliced } };
      }
      await registry.writeInfisicalAuditCursor(cursor);

      const at = Date.parse(hour) + (withGap ? 305_000 : 5_000);
      const rows = Array.from({ length: 1000 }, (_, index) =>
        rawLog(
          `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`,
          new Date(at).toISOString()
        )
      );
      const now = new Date('2026-12-16T01:10:00.000Z');
      const shifted = async (input: RequestInfo | URL): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const from = Date.parse(url.searchParams.get('startDate') ?? '');
        const to = Date.parse(url.searchParams.get('endDate') ?? '');
        const offset = url.searchParams.get('offset');
        return Response.json({
          auditLogs: from <= at && at < to ? (offset === '0' ? rows : rows.slice(-1)) : [],
        });
      };
      for (const attempts of [1, 2]) {
        expect(await runInfisicalAuditExport(testEnv(TOKEN), now, shifted)).toMatchObject(
          withGap ? { status: 'incomplete', gaps: 1 } : { status: 'ok', deferred: true }
        );
        const saved = await registry.readInfisicalAuditCursor();
        expect(lane === 'hourly' ? saved.hourlyDeferredAttempts : saved.dailyDeferredAttempts).toBe(
          attempts
        );
      }
      // The third no-progress deferral gaps the stalled hour instead of stalling every later one.
      expect(await runInfisicalAuditExport(testEnv(TOKEN), now, shifted)).toMatchObject({
        status: 'incomplete',
        gaps: 1,
      });
      const saved = await registry.readInfisicalAuditCursor();
      if (lane === 'hourly') {
        expect(saved.hourlyGaps).toEqual([hour]);
        expect(saved.hourlyProgress).toBeNull();
        expect(saved.hourlyDeferredAttempts).toBe(0);
      } else {
        expect(saved.dailyProgress?.gaps).toEqual([hour]);
        expect(saved.dailyDeferredAttempts).toBe(0);
      }
    }
  );

  it.each(['hourly', 'daily'])(
    'keeps the next %s slice when a compressed archive exceeds its cap',
    async lane => {
      await resetCursor();
      const registry = getRegistryDOStub(env);
      const cursor = await registry.readInfisicalAuditCursor();
      const day = lane === 'hourly' ? '2026-12-17' : '2026-12-16';
      const hour = `${day}T00:00:00.000Z`;
      const sliced = { hourStart: hour, slices: {}, gaps: [] };
      if (lane === 'hourly') {
        cursor.hourlyAnchor = hour;
        cursor.hourlyProgress = sliced;
      } else {
        cursor.dailyAnchor = hour;
        cursor.dailyProgress = { day: hour, hours: {}, gaps: [], hourSlices: { '00': sliced } };
      }
      await registry.writeInfisicalAuditCursor(cursor);
      const logs = rangeStub([
        rawLog(LOG_A, `${day}T00:01:00.000Z`),
        rawLog(LOG_B, `${day}T00:06:00.000Z`),
      ]);
      const forwarded: string[] = [];
      const compress = archive.gzipBytes;
      const fake = vi
        .spyOn(archive, 'gzipBytes')
        .mockImplementation(async bytes =>
          new TextDecoder().decode(bytes).includes(LOG_A)
            ? new Uint8Array(8 * 1024 * 1024 + 1)
            : compress(bytes)
        );
      try {
        const result = await runInfisicalAuditExport(
          testEnv(TOKEN),
          new Date('2026-12-17T01:10:00.000Z'),
          async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (url.hostname === 'axiom.test' && typeof init?.body === 'string')
              forwarded.push(init.body);
            return logs(input, init);
          }
        );
        expect(result).toMatchObject({ status: 'incomplete', gaps: 1 });
        expect(forwarded.join('')).toContain(LOG_B);
        expect(forwarded.join('')).not.toContain(LOG_A);
        const saved = await registry.readInfisicalAuditCursor();
        expect(lane === 'hourly' ? saved.hourlySliceGaps : saved.dailyGappedHours).toEqual([hour]);
      } finally {
        fake.mockRestore();
      }
    }
  );

  it('never clears a permanent hourly gap on a later Infisical response', async () => {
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
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: ['2026-12-10T09:00:00.000Z'],
      dailyGaps: [],
      dailyGappedHours: [],
      hourlyProgress: null,
      hourlySliceGaps: [],
    });
    const empty = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub([])
    );
    expect(empty).toMatchObject({ status: 'incomplete', gaps: 1 });
    const events = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub([rawLog(LOG_A, '2026-12-10T09:10:00.000Z')])
    );
    expect(events).toMatchObject({ status: 'incomplete', gaps: 1 });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.hourlyGaps).toEqual(['2026-12-10T09:00:00.000Z']);
    expect(cursor.hourlyThrough).toBeNull();
    expect(cursor.hourlyScannedThrough).toBe('2026-12-10T11:00:00.000Z');
  });

  it('pending hourly replay coalesces delivery', async () => {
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
      hourlyDeferredAttempts: 0,
      pendingHourly: { hourStart: hour.toISOString(), key, digest },
      hourlyGaps: [],
      dailyGaps: [],
      dailyGappedHours: [],
      hourlyProgress: null,
      hourlySliceGaps: [],
    });
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub([])
    );
    expect(result).toMatchObject({ status: 'ok' });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.pendingHourly).toBeNull();
    expect(cursor.hourlyThrough).toBe('2026-12-10T11:00:00.000Z');
  });

  it.each(['validation', 'rejected'] as const)(
    'records an hour that fails %s as a durable gap and exports the next hour',
    async cause => {
      await resetCursor();
      const registry = getRegistryDOStub(env);
      const cursor = await registry.readInfisicalAuditCursor();
      cursor.hourlyThrough = '2026-12-20T08:00:00.000Z';
      cursor.hourlyScannedThrough = '2026-12-20T08:00:00.000Z';
      cursor.hourlyAnchor = '2026-12-20T08:00:00.000Z';
      await registry.writeInfisicalAuditCursor(cursor);
      // A new event class fails validation; a valid row Axiom answers with 422 is rejected.
      const bad = rawLog(
        LOG_A,
        '2026-12-20T09:10:00.000Z',
        cause === 'validation' ? { event: { type: 'get-secret', class: 'new-class' } } : {}
      );
      const reply = rangeStub([bad, rawLog(LOG_B, '2026-12-20T10:10:00.000Z')]);
      const posted: string[] = [];
      const result = await runInfisicalAuditExport(
        testEnv(TOKEN),
        new Date('2026-12-20T11:10:00.000Z'),
        async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.hostname === 'axiom.test') {
            const body = typeof init?.body === 'string' ? init.body : '';
            if (body.includes(LOG_A)) return new Response('rejected', { status: 422 });
            posted.push(body);
          }
          return reply(input, init);
        }
      );
      expect(result).toMatchObject({ status: 'incomplete', gaps: 1 });
      const saved = await registry.readInfisicalAuditCursor();
      expect(saved.hourlyGaps).toEqual(['2026-12-20T09:00:00.000Z']);
      expect(saved.hourlyThrough).toBe('2026-12-20T08:00:00.000Z');
      expect(saved.hourlyScannedThrough).toBe('2026-12-20T10:00:00.000Z');
      expect(saved.pendingHourly).toBeNull();
      expect(saved.hourlyProgress).toBeNull();
      expect(posted.join('')).toContain(LOG_B);
      expect(
        await listObjectKeys(`${INFISICAL_AUDIT_EXPORT_PREFIXES.hourly}2026-12-20T10-`)
      ).toHaveLength(1);
    }
  );

  it('fails a pending hourly replay that never fits its budget once its deferrals run out', async () => {
    await resetCursor();
    const hour = new Date('2026-12-21T09:00:00.000Z');
    const logs = Array.from({ length: 501 }, (_, index) => {
      const sanitized = sanitizeInfisicalAuditLog(
        rawLog(
          `77777777-7777-4777-8777-${String(index).padStart(12, '0')}`,
          '2026-12-21T09:10:00.000Z'
        )
      );
      if (!sanitized.ok) throw new Error('expected a sanitized log');
      return sanitized.log;
    });
    const jsonl = infisicalJsonl(logs);
    const digest = await sha256Hex(new TextEncoder().encode(jsonl));
    const key = infisicalHourlyKey(hour, digest);
    await putImmutable(env.AUDIT_ARCHIVE, key, await gzipText(jsonl), 'application/gzip');
    const registry = getRegistryDOStub(env);
    const cursor = await registry.readInfisicalAuditCursor();
    cursor.hourlyScannedThrough = hour.toISOString();
    cursor.hourlyAnchor = hour.toISOString();
    cursor.pendingHourly = { hourStart: hour.toISOString(), key, digest };
    await registry.writeInfisicalAuditCursor(cursor);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Each Axiom post spends the whole run budget, so the replay's second post never starts.
      const reply = rangeStub([]);
      const slow = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === 'axiom.test') vi.setSystemTime(Date.now() + 5 * 60_000);
        return reply(input, init);
      };
      const now = new Date('2026-12-21T10:10:00.000Z');
      for (const attempts of [1, 2]) {
        expect(await runInfisicalAuditExport(testEnv(TOKEN), now, slow)).toMatchObject({
          status: 'ok',
          deferred: true,
        });
        expect((await registry.readInfisicalAuditCursor()).hourlyDeferredAttempts).toBe(attempts);
      }
      expect(await runInfisicalAuditExport(testEnv(TOKEN), now, slow)).toEqual({
        status: 'failed',
        detail: 'hourly_budget_exhausted',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails once activated when the read-only token disappears', async () => {
    await resetCursor();
    const registry = getRegistryDOStub(env);
    const cursor = await registry.readInfisicalAuditCursor();
    cursor.hourlyAnchor = '2026-12-08T09:00:00.000Z';
    await registry.writeInfisicalAuditCursor(cursor);
    const mock = sink([]);
    expect(
      await runInfisicalAuditExport(testEnv({}), new Date('2026-12-08T10:10:00.000Z'), mock.impl)
    ).toEqual({ status: 'failed', detail: 'token_missing' });
    expect(mock.requests).toEqual([]);
  });

  it('refuses a pending part whose stored rows are not the text its digest names', async () => {
    await resetCursor();
    const sanitized = sanitizeInfisicalAuditLog(rawLog(LOG_A, '2026-12-22T09:10:00.000Z'));
    if (!sanitized.ok) throw new Error('expected a sanitized log');
    const jsonl = infisicalJsonl([sanitized.log]);
    const digest = await sha256Hex(new TextEncoder().encode(jsonl));
    // The same row twice still dedupes to the recorded digest, but it is not the archived text.
    expect(() => parseInfisicalJsonl(jsonl + jsonl)).toThrow();
    const hour = new Date('2026-12-22T09:00:00.000Z');
    const key = infisicalHourlyKey(hour, digest);
    await putImmutable(env.AUDIT_ARCHIVE, key, await gzipText(jsonl + jsonl), 'application/gzip');
    const registry = getRegistryDOStub(env);
    const cursor = await registry.readInfisicalAuditCursor();
    cursor.hourlyScannedThrough = hour.toISOString();
    cursor.hourlyAnchor = hour.toISOString();
    cursor.pendingHourly = { hourStart: hour.toISOString(), key, digest };
    await registry.writeInfisicalAuditCursor(cursor);
    const mock = sink([]);
    expect(
      await runInfisicalAuditExport(testEnv(TOKEN), new Date('2026-12-22T10:10:00.000Z'), mock.impl)
    ).toMatchObject({ status: 'failed' });
    expect(mock.requests.filter(url => url.startsWith(AXIOM_URL))).toEqual([]);
    expect((await registry.readInfisicalAuditCursor()).pendingHourly).not.toBeNull();
  });

  it('keeps daily delivery pinned before a permanent incomplete day', async () => {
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
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [],
      dailyGaps: [],
      dailyGappedHours: [],
      hourlyProgress: null,
      hourlySliceGaps: [],
    });
    // One log too large for any page: a permanent size failure at the 1-minute floor.
    const fixture = [
      rawLog('55555555-5555-4555-8555-555555555555', '2026-12-08T00:10:00.000Z', {
        userAgent: 'x'.repeat(5_000_000),
      }),
    ];
    const first = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(fixture)
    );
    expect(first).toMatchObject({ status: 'incomplete', days: 2 });
    const afterFirst = await registry.readInfisicalAuditCursor();
    expect(afterFirst.dailyGaps).toEqual(['2026-12-08']);
    expect(afterFirst.dailyGappedHours).toEqual(['2026-12-08T00:00:00.000Z']);
    expect(afterFirst.dailyThrough).toBeNull();
    expect(afterFirst.dailyScannedThrough).toBe('2026-12-09T00:00:00.000Z');
    const manifestKeys = (await listObjectKeys(INFISICAL_AUDIT_EXPORT_PREFIXES.daily)).filter(key =>
      key.includes('/2026-12-08/manifest-')
    );
    let manifestGaps: string[] = [];
    for (const manifestKey of manifestKeys) {
      const stored = await env.AUDIT_ARCHIVE.get(manifestKey);
      if (stored === null) continue;
      const parsed = JSON.parse(await new Response(stored.body).text()) as { gaps?: string[] };
      if (parsed.gaps?.includes('2026-12-08T00:00:00.000Z')) manifestGaps = parsed.gaps;
    }
    expect(manifestGaps).toEqual(['2026-12-08T00:00:00.000Z']);
    const later = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub([])
    );
    expect(later).toMatchObject({ status: 'incomplete', gaps: 1 });
    const afterLater = await registry.readInfisicalAuditCursor();
    expect(afterLater.dailyGaps).toEqual(['2026-12-08']);
    expect(afterLater.dailyGappedHours).toEqual(['2026-12-08T00:00:00.000Z']);
    expect(afterLater.dailyThrough).toBeNull();
    expect(afterLater.dailyScannedThrough).toBe('2026-12-09T00:00:00.000Z');
  });

  it('pulls the daily boundary back when a lookback pass gaps a delivered day', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T11:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T11:00:00.000Z',
      hourlyAnchor: '2026-12-10T11:00:00.000Z',
      dailyThrough: '2026-12-08T00:00:00.000Z',
      dailyScannedThrough: '2026-12-08T00:00:00.000Z',
      dailyAnchor: '2026-12-06T00:00:00.000Z',
      axiomDigests: {},
      dailyProgress: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [],
      dailyGaps: [],
      dailyGappedHours: [],
      hourlyProgress: null,
      hourlySliceGaps: [],
    });
    // One log too large for any page inside 2026-12-08: the lookback pass must record the day
    // as a permanent size gap even though the delivered boundary had already crossed it.
    const fixture = [
      rawLog('66666666-6666-4666-8666-666666666666', '2026-12-08T00:10:00.000Z', {
        userAgent: 'x'.repeat(5_000_000),
      }),
    ];
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(fixture)
    );
    expect(result).toMatchObject({ status: 'incomplete', days: 2, gaps: 1 });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.dailyGaps).toEqual(['2026-12-08']);
    // The boundary stops on the healthy day before the gap; the scan still moved past it.
    expect(cursor.dailyThrough).toBe('2026-12-07T00:00:00.000Z');
    expect(cursor.dailyScannedThrough).toBe('2026-12-09T00:00:00.000Z');
  });

  it('resumes a paused dailyProgress from its pending part without refetching', async () => {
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
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [],
      dailyGaps: [],
      dailyGappedHours: [],
      hourlyProgress: null,
      hourlySliceGaps: [],
    });
    const events = [rawLog(LOG_A, '2026-12-08T00:10:00.000Z')];
    const axiomDown = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'axiom.test') return new Response('down', { status: 503 });
      return rangeStub(events)(input, init);
    };
    await runInfisicalAuditExport(testEnv(TOKEN), new Date('2026-12-10T12:10:00.000Z'), axiomDown);
    const paused = await registry.readInfisicalAuditCursor();
    expect(paused.dailyProgress?.day).toBe('2026-12-08T00:00:00.000Z');
    expect(paused.dailyProgress?.hours['00']).toMatchObject({ events: 1, posted: false });
    const requests: string[] = [];
    const healthyBase = rangeStub(events);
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
    expect(cursor.dailyProgress).toBeNull();
    expect(cursor.dailyGaps).toEqual([]);
    expect(cursor.dailyThrough).toBe('2026-12-09T00:00:00.000Z');
  });
  it('does not advance the daily scan when the gap ledger is at capacity', async () => {
    const registry = getRegistryDOStub(env);
    const fullLedger = Array.from({ length: 200 }, (_, index) =>
      new Date(Date.parse('2025-01-01T00:00:00.000Z') + index * 86_400_000)
        .toISOString()
        .slice(0, 10)
    );
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T11:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T11:00:00.000Z',
      hourlyAnchor: '2026-12-10T11:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: null,
      dailyAnchor: '2026-12-08T00:00:00.000Z',
      axiomDigests: {},
      dailyProgress: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [],
      dailyGaps: fullLedger,
      dailyGappedHours: [],
      hourlyProgress: null,
      hourlySliceGaps: [],
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fixture = [
      rawLog('55555555-5555-4555-8555-555555555555', '2026-12-08T00:10:00.000Z', {
        userAgent: 'x'.repeat(5_000_000),
      }),
    ];
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      rangeStub(fixture)
    );
    expect(result).toMatchObject({ status: 'incomplete', gaps: 200 });
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.dailyGaps).toHaveLength(200);
    expect(cursor.dailyGaps).not.toContain('2026-12-08');
    expect(cursor.dailyScannedThrough).toBeNull();
    expect(cursor.dailyThrough).toBeNull();
    expect(
      logged.mock.calls.some(call =>
        String(call[0]).includes('"event":"infisical_audit.gap_capacity_reached"')
      )
    ).toBe(true);
    logged.mockRestore();
  });
  it('reconciles a late event on a healthy hour of a permanently gapped day', async () => {
    const registry = getRegistryDOStub(env);
    await registry.writeInfisicalAuditCursor({
      hourlyThrough: '2026-12-10T11:00:00.000Z',
      hourlyScannedThrough: '2026-12-10T11:00:00.000Z',
      hourlyAnchor: '2026-12-10T11:00:00.000Z',
      dailyThrough: null,
      dailyScannedThrough: '2026-12-09T00:00:00.000Z',
      dailyAnchor: '2026-12-08T00:00:00.000Z',
      axiomDigests: {},
      dailyProgress: null,
      hourlyDeferredAttempts: 0,
      pendingHourly: null,
      hourlyGaps: [],
      dailyGaps: ['2026-12-08'],
      dailyGappedHours: ['2026-12-08T09:00:00.000Z'],
      hourlyProgress: null,
      hourlySliceGaps: [],
    });
    const requests: string[] = [];
    const axiomBodies: string[] = [];
    const base = rangeStub([rawLog(LOG_A, '2026-12-08T10:10:00.000Z')]);
    const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      requests.push(url);
      if (url.startsWith(AXIOM_URL))
        axiomBodies.push(typeof init?.body === 'string' ? init.body : '');
      return base(input, init);
    };
    const result = await runInfisicalAuditExport(
      testEnv(TOKEN),
      new Date('2026-12-10T12:10:00.000Z'),
      impl
    );
    expect(result).toMatchObject({ status: 'incomplete', gaps: 1 });
    expect(axiomBodies.join('')).toContain(LOG_A);
    expect(requests.some(url => url.includes('startDate=2026-12-08T09%3A00%3A00.000Z'))).toBe(
      false
    );
    expect(requests.some(url => url.includes('startDate=2026-12-08T10%3A00%3A00.000Z'))).toBe(true);
    const cursor = await registry.readInfisicalAuditCursor();
    expect(cursor.dailyGaps).toEqual(['2026-12-08']);
    expect(cursor.dailyGappedHours).toEqual(['2026-12-08T09:00:00.000Z']);
    expect(cursor.dailyThrough).toBeNull();
    expect(cursor.dailyScannedThrough).toBe('2026-12-09T00:00:00.000Z');
  });

  it('checkpoints empty hourly and daily windows once without a delivery call', async () => {
    await resetCursor();
    const registry = getRegistryDOStub(env);
    const hour = '2026-12-17T00:00:00.000Z';
    const cursor = await registry.readInfisicalAuditCursor();
    cursor.hourlyAnchor = hour;
    cursor.hourlyProgress = { hourStart: hour, slices: {}, gaps: [] };
    cursor.dailyAnchor = '2026-12-16T00:00:00.000Z';
    await registry.writeInfisicalAuditCursor(cursor);

    const checkpoints: string[] = [];
    const stub = new Proxy(registry, {
      get(target, key, receiver) {
        if (key === 'writeInfisicalAuditCursor') {
          return async (next: InfisicalAuditCursor) => {
            checkpoints.push(JSON.stringify(next));
            await target.writeInfisicalAuditCursor(next);
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const registryBinding = new Proxy(env.AUDIT_REGISTRY, {
      get(target, key, receiver) {
        return key === 'getByName' ? () => stub : Reflect.get(target, key, receiver);
      },
    });
    const mock = sink([]);
    const result = await runInfisicalAuditExport(
      { ...testEnv(TOKEN), AUDIT_REGISTRY: registryBinding },
      new Date('2026-12-17T01:10:00.000Z'),
      mock.impl
    );
    expect(result).toMatchObject({ status: 'ok', hours: 1, days: 1 });
    expect(mock.requests.filter(url => url.startsWith(AXIOM_URL))).toEqual([]);
    expect(checkpoints.length).toBeGreaterThan(0);
    for (let index = 1; index < checkpoints.length; index++) {
      expect(checkpoints[index]).not.toBe(checkpoints[index - 1]);
    }
  });
});

describe('postAxiom', () => {
  it('maps chunks lazily through a bounded pool and records the digest only after all succeed', async () => {
    const { logs, mapped } = trackedLogs(AXIOM_EVENTS_PER_POST * 5);
    const cursor = emptyCursor();
    const chunks: string[][] = [];
    const releases: (() => void)[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let firstRequestMapped = 0;
    const http: typeof fetch = async (_input, init) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as {
        id: string;
      }[];
      if (chunks.length === 0) firstRequestMapped = mapped.size;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      chunks.push(body.map(event => event.id));
      await new Promise<void>(resolve => releases.push(resolve));
      inFlight -= 1;
      return Response.json({ ingested: body.length, failed: 0 });
    };

    const pending = postAxiom(
      testEnv(TOKEN),
      'infisical-audit/hourly/key.jsonl.gz',
      'digest-1',
      logs,
      cursor,
      http,
      createFetchBudget(100)
    );
    await waitFor(() => chunks.length === AXIOM_INGEST_CONCURRENCY);
    expect(inFlight).toBe(AXIOM_INGEST_CONCURRENCY);
    expect(firstRequestMapped).toBe(AXIOM_EVENTS_PER_POST);
    expect(mapped.size).toBe(AXIOM_INGEST_CONCURRENCY * AXIOM_EVENTS_PER_POST);

    releases.shift()?.();
    await waitFor(() => chunks.length === 5);
    while (releases.length > 0) releases.shift()?.();

    await expect(pending).resolves.toBe('ok');
    expect(maxInFlight).toBe(AXIOM_INGEST_CONCURRENCY);
    expect(chunks.every(chunk => chunk.length === AXIOM_EVENTS_PER_POST)).toBe(true);
    expect(new Set(chunks.flat()).size).toBe(AXIOM_EVENTS_PER_POST * 5);
    expect(mapped.size).toBe(AXIOM_EVENTS_PER_POST * 5);
    expect(cursor.axiomDigests['infisical-audit/hourly/key.jsonl.gz']).toBe('digest-1');
  });

  it('stops starting chunks after the first failure and waits for in-flight chunks to settle', async () => {
    const { logs } = trackedLogs(AXIOM_EVENTS_PER_POST * 5);
    const cursor = emptyCursor();
    const releases: (() => void)[] = [];
    let requests = 0;
    let inFlight = 0;
    let settled = 0;
    const http: typeof fetch = async () => {
      const index = requests;
      requests += 1;
      inFlight += 1;
      await new Promise<void>(resolve => releases.push(resolve));
      inFlight -= 1;
      settled += 1;
      if (index === 1) return new Response('down', { status: 503 });
      return Response.json({ ingested: AXIOM_EVENTS_PER_POST, failed: 0 });
    };
    let outcome: unknown = 'pending';
    const pending = postAxiom(
      testEnv(TOKEN),
      'infisical-audit/hourly/failing.jsonl.gz',
      'digest-fail',
      logs,
      cursor,
      http,
      createFetchBudget(100)
    );
    void pending.then(
      value => {
        outcome = value;
      },
      error => {
        outcome = error;
      }
    );

    await waitFor(() => requests === AXIOM_INGEST_CONCURRENCY);
    releases[1]?.();
    await settleTasks();
    expect(outcome).toBe('pending');
    expect(inFlight).toBe(AXIOM_INGEST_CONCURRENCY - 1);
    expect(requests).toBe(AXIOM_INGEST_CONCURRENCY);

    for (let index = 0; index < releases.length; index++) {
      if (index !== 1) releases[index]?.();
    }
    await expect(pending).rejects.toThrow('axiom_unavailable:http_503');
    expect(requests).toBe(AXIOM_INGEST_CONCURRENCY);
    expect(settled).toBe(AXIOM_INGEST_CONCURRENCY);
    expect(cursor.axiomDigests).toEqual({});
  });

  it('skips empty and already-delivered logs and checks the deadline before mapping a chunk', async () => {
    const { logs, mapped } = trackedLogs(AXIOM_EVENTS_PER_POST * 2);
    const cursor = emptyCursor();
    let calls = 0;
    const http: typeof fetch = async () => {
      calls += 1;
      return Response.json({ ingested: 0, failed: 0 });
    };
    await expect(
      postAxiom(testEnv(TOKEN), 'empty', 'digest-empty', [], cursor, http, createFetchBudget(100))
    ).resolves.toBe('skipped');
    cursor.axiomDigests.delivered = 'digest-delivered';
    await expect(
      postAxiom(
        testEnv(TOKEN),
        'delivered',
        'digest-delivered',
        logs,
        cursor,
        http,
        createFetchBudget(100)
      )
    ).resolves.toBe('skipped');
    await expect(
      postAxiom(testEnv(TOKEN), 'expired', 'digest-expired', logs, cursor, http, {
        requests: 100,
        deadline: Date.now() - 1,
      })
    ).rejects.toMatchObject({ name: 'InfisicalAuditFetchError', stage: 'budget' });
    expect(calls).toBe(0);
    expect(mapped.size).toBe(0);
  });
});

describe('runInfisicalAuditExport with Workers OIDC', () => {
  const LOGIN_URL = 'https://infisical.test/api/v1/auth/jwt-auth/login';
  const IDENTITY_ID = 'e3be17c4-d5fb-41d6-9ebd-21ecbe596513';
  const NOW = new Date('2026-12-08T10:10:00.000Z');

  function oidcEnv(
    getToken: () => Promise<string>,
    identityId: string | undefined,
    secrets: Record<string, string> = {}
  ): Env {
    return {
      ...testEnv(secrets),
      INFISICAL_AUDIT_OIDC: { getToken },
      INFISICAL_AUDIT_IDENTITY_ID: identityId,
    };
  }

  /** Answers the JWT Auth login with `login`, audit-log pages from `logs`, and Axiom. */
  function oidcSink(login: () => Response, logs: unknown[] = []) {
    const inner = sink(logs);
    const logins: { body: unknown; redirect: RequestInit['redirect'] }[] = [];
    const auditAuth = new Set<string>();
    const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === LOGIN_URL) {
        expect(init?.method).toBe('POST');
        logins.push({
          body: JSON.parse(typeof init?.body === 'string' ? init.body : 'null'),
          redirect: init?.redirect,
        });
        return login();
      }
      if (url.startsWith(INFISICAL_URL)) {
        auditAuth.add(new Headers(init?.headers).get('authorization') ?? '');
      }
      return inner.impl(input, init);
    };
    return { impl, logins, auditAuth, requests: inner.requests };
  }

  async function cursorUntouched(): Promise<void> {
    const cursor = await getRegistryDOStub(env).readInfisicalAuditCursor();
    expect(cursor.hourlyAnchor).toBeNull();
    expect(cursor.hourlyThrough).toBeNull();
    expect(cursor.dailyThrough).toBeNull();
  }

  it('exchanges the OIDC token once per run and exports every window with the access token', async () => {
    await resetCursor();
    const getToken = vi.fn(async () => 'workers-oidc-jwt');
    const mock = oidcSink(
      () => Response.json({ accessToken: 'short-lived-access', expiresIn: 3600 }),
      [rawLog(LOG_A, '2026-12-08T09:10:00.000Z')]
    );

    const result = await runInfisicalAuditExport(oidcEnv(getToken, IDENTITY_ID), NOW, mock.impl);

    expect(result).toMatchObject({ status: 'ok', hours: 1, days: 2 });
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(mock.logins).toEqual([
      { body: { identityId: IDENTITY_ID, jwt: 'workers-oidc-jwt' }, redirect: 'manual' },
    ]);
    // Hourly and daily windows share the one exchanged token.
    expect(mock.requests.filter(url => url.startsWith(INFISICAL_URL)).length).toBeGreaterThan(1);
    expect([...mock.auditAuth]).toEqual(['Bearer short-lived-access']);
  });

  it('fails closed without an identity id, never falling back to the STS token', async () => {
    for (const identityId of [undefined, '  ']) {
      await resetCursor();
      const getToken = vi.fn(async () => 'workers-oidc-jwt');
      const mock = oidcSink(() =>
        Response.json({ accessToken: 'short-lived-access', expiresIn: 3600 })
      );
      const result = await runInfisicalAuditExport(
        oidcEnv(getToken, identityId, TOKEN),
        NOW,
        mock.impl
      );
      expect(result).toEqual({ status: 'failed', detail: 'oidc_identity_missing' });
      expect(getToken).not.toHaveBeenCalled();
      expect(mock.requests).toEqual([]);
      await cursorUntouched();
    }
  });

  it('fails closed when identity id is set without the OIDC binding', async () => {
    await resetCursor();
    const mock = oidcSink(() =>
      Response.json({ accessToken: 'short-lived-access', expiresIn: 3600 })
    );
    const result = await runInfisicalAuditExport(
      { ...testEnv(TOKEN), INFISICAL_AUDIT_IDENTITY_ID: IDENTITY_ID },
      NOW,
      mock.impl
    );
    expect(result).toEqual({ status: 'failed', detail: 'oidc_binding_missing' });
    expect(mock.requests).toEqual([]);
    await cursorUntouched();
  });

  it('fails closed in production without OIDC configuration, never reading a stored token', async () => {
    await resetCursor();
    const mock = oidcSink(() =>
      Response.json({ accessToken: 'short-lived-access', expiresIn: 3600 })
    );
    const result = await runInfisicalAuditExport(
      { ...testEnv(TOKEN), AUDIT_ENVIRONMENT: 'production' },
      NOW,
      mock.impl
    );
    expect(result).toEqual({ status: 'failed', detail: 'oidc_binding_missing' });
    expect(mock.requests).toEqual([]);
    await cursorUntouched();
  });

  it('fails closed in an unrecognized environment without OIDC configuration', async () => {
    await resetCursor();
    const mock = oidcSink(() => Response.json({ accessToken: 'short-lived-access' }));
    const result = await runInfisicalAuditExport(
      { ...testEnv(TOKEN), AUDIT_ENVIRONMENT: 'staging' as unknown as Env['AUDIT_ENVIRONMENT'] },
      NOW,
      mock.impl
    );
    expect(result).toEqual({ status: 'failed', detail: 'oidc_binding_missing' });
    expect(mock.requests).toEqual([]);
    await cursorUntouched();
  });

  it('fails closed when the OIDC token is unavailable', async () => {
    await resetCursor();
    const mock = oidcSink(() =>
      Response.json({ accessToken: 'short-lived-access', expiresIn: 3600 })
    );
    const result = await runInfisicalAuditExport(
      oidcEnv(
        async () => {
          throw new Error('binding unavailable');
        },
        IDENTITY_ID,
        TOKEN
      ),
      NOW,
      mock.impl
    );
    expect(result).toEqual({ status: 'failed', detail: 'oidc_get_token_failed' });
    expect(mock.logins).toEqual([]);
    expect(mock.requests).toEqual([]);
    await cursorUntouched();
  });

  it.each([
    ['oidc_login_http_401', () => new Response('denied', { status: 401 })],
    ['oidc_login_http_500', () => new Response('down', { status: 500 })],
    ['oidc_login_invalid_response', () => Response.json({ expiresIn: 3600 })],
    ['oidc_login_invalid_response', () => Response.json({ accessToken: 'short-lived-access' })],
    ['oidc_login_invalid_response', () => new Response('not json', { status: 200 })],
  ])('fails closed with %s when the login is refused or malformed', async (detail, login) => {
    await resetCursor();
    const getToken = vi.fn(async () => 'workers-oidc-jwt');
    const mock = oidcSink(login);
    const result = await runInfisicalAuditExport(
      oidcEnv(getToken, IDENTITY_ID, TOKEN),
      NOW,
      mock.impl
    );
    expect(result).toEqual({ status: 'failed', detail });
    expect(mock.logins).toHaveLength(1);
    expect(mock.requests).toEqual([]);
    await cursorUntouched();
  });
});
