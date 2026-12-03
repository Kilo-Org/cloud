import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditEventSchema, type AuditEvent } from '@kilocode/sts-contracts';
import {
  credentialIssuanceRecorder,
  type WebCredentialIssuanceObservation,
} from './credential-issuance-receipts';

const VERSION = 'dpl_0123456789abcdefGHIJKLMNOP';

async function readOutbox(path: string): Promise<AuditEvent[]> {
  const text = await readFile(path, 'utf8');
  return text
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => AuditEventSchema.parse(JSON.parse(line)));
}

describe('credential issuance receipts', () => {
  let directory: string;
  let outbox: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'web-issuance-'));
    outbox = join(directory, 'nested', 'outbox.jsonl');
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const runtime = (overrides: Record<string, string | undefined> = {}) => ({
    CREDENTIAL_ISSUANCE_RECEIPTS: 'true',
    CREDENTIAL_ISSUANCE_RECEIPTS_OUTBOX: outbox,
    VERCEL_DEPLOYMENT_ID: VERSION,
    IS_IN_AUTOMATED_TEST: '1',
    ...overrides,
  });

  it('produces nothing with the switch off', async () => {
    expect(credentialIssuanceRecorder({})).toBeNull();
    expect(credentialIssuanceRecorder({ CREDENTIAL_ISSUANCE_RECEIPTS: 'false' })).toBeNull();
  });

  it('records a device-code pair as one access and one refresh receipt', async () => {
    const record = credentialIssuanceRecorder(runtime());
    if (record === null) throw new Error('expected a recorder');
    await record({ route: 'device_auth_token', returnedRefresh: true });

    const events = await readOutbox(outbox);
    expect(events).toHaveLength(2);
    expect(events.map(event => event.data)).toMatchObject([
      { activityId: 1, actor: { kind: 'system', id: 'web' } },
      { activityId: 1, actor: { kind: 'system', id: 'web' } },
    ]);
    expect(events.map(event => event.data.attributes)).toEqual([
      {
        producer: 'web',
        route: 'device_auth_token',
        version: VERSION,
        family: 'legacy',
        kind: 'access',
        flow: 'device_code',
        change: 'created',
      },
      {
        producer: 'web',
        route: 'device_auth_token',
        version: VERSION,
        family: 'legacy',
        kind: 'refresh',
        flow: 'device_code',
        change: 'created',
      },
    ]);
    expect(events[0].source).toBe('kilo:credential-issuance:development');
    expect(events[0].id).not.toBe(events[1].id);
  });

  it('records an access-only sign-in and a rotating refresh distinctly', async () => {
    const record = credentialIssuanceRecorder(runtime());
    if (record === null) throw new Error('expected a recorder');
    const observations: WebCredentialIssuanceObservation[] = [
      { route: 'native_token', returnedRefresh: false },
      { route: 'native_refresh', returnedRefresh: true },
    ];
    for (const observation of observations) await record(observation);

    const events = await readOutbox(outbox);
    expect(events).toHaveLength(3);
    expect(events.map(event => event.data.attributes)).toMatchObject([
      { route: 'native_token', kind: 'access', change: 'created' },
      { route: 'native_refresh', kind: 'access', change: 'validity_extended' },
      { route: 'native_refresh', kind: 'refresh', change: 'created' },
    ]);
    expect(events[1].data.activityId).toBe(3);
  });

  it('emits nothing when a hosted deployment has no sink yet', async () => {
    const record = credentialIssuanceRecorder(runtime({ VERCEL: '1', VERCEL_ENV: 'production' }));
    if (record === null) throw new Error('expected a recorder');
    await expect(
      record({ route: 'native_exchange', returnedRefresh: true })
    ).resolves.toBeUndefined();

    await expect(readFile(outbox, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('emits nothing without a serving deployment id', async () => {
    const record = credentialIssuanceRecorder(runtime({ VERCEL_DEPLOYMENT_ID: undefined }));
    if (record === null) throw new Error('expected a recorder');
    await record({ route: 'native_token', returnedRefresh: true });
    await expect(readFile(outbox, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
