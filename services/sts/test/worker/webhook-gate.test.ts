import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WEBHOOK_SECRET_TTL_MS,
  WebhookGate,
  parseWebhookSignature,
} from '../../src/infisical/webhook';
import { signWebhook, webhookBody } from './webhook';

const SECRET = 'webhook-secret-from-the-refresher';

function gate(options?: { secret?: () => string; failLoads?: () => boolean }) {
  let clock = Date.now();
  let loads = 0;
  const request = {
    loadSecret: async () => {
      loads += 1;
      if (options?.failLoads?.()) throw new Error('refresher unavailable');
      return options?.secret?.() ?? SECRET;
    },
    projectId: 'test-project-id',
    environmentSlug: 'development',
  };
  const instance = new WebhookGate({ now: () => clock });
  return {
    verify: (body: string, signature: string | null) => instance.verify(body, signature, request),
    loads: () => loads,
    advance: (ms: number) => {
      clock += ms;
    },
    body: () => webhookBody({ timestamp: clock }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseWebhookSignature', () => {
  it('parses valid signatures and rejects malformed ones', () => {
    const digest = 'a'.repeat(64);
    expect(parseWebhookSignature(`t=1700000000000;${digest}`)).toEqual({
      timestamp: 1700000000000,
      digest,
    });
    expect(parseWebhookSignature(`t=1;${digest}`)).toEqual({ timestamp: 1, digest });
    for (const invalid of [
      null,
      '',
      'not-a-signature',
      `t=;${digest}`,
      `t=${'1'.repeat(17)};${digest}`,
      `t=1;${'A'.repeat(64)}`,
      `t=1;${'a'.repeat(63)}`,
      `t=1;${digest};extra`,
      ` t=1;${digest}`,
    ]) {
      expect(parseWebhookSignature(invalid)).toBeNull();
    }
  });
});

describe('webhook gate', () => {
  it('refuses malformed and stale signatures without loading the secret', async () => {
    const subject = gate();
    const body = subject.body();
    expect(await subject.verify(body, 'not-a-signature')).toEqual({
      status: 'rejected',
      reason: 'malformed',
    });
    expect(await subject.verify(body, null)).toEqual({
      status: 'rejected',
      reason: 'malformed',
    });
    subject.advance(10 * 60 * 1000);
    // A validly signed but old delivery is stale before any load or HMAC.
    expect(await subject.verify(body, await signWebhook(SECRET, body))).toEqual({
      status: 'rejected',
      reason: 'stale',
    });
    expect(subject.loads()).toBe(0);
  });
  it('lets a forged flood cost no refresher call after the first load', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const subject = gate();
    const body = subject.body();
    expect(await subject.verify(body, await signWebhook(SECRET, body))).toEqual({
      status: 'refresh',
    });
    expect(subject.loads()).toBe(1);

    for (let attempt = 0; attempt < 50; attempt += 1) {
      const forged = subject.body();
      expect(await subject.verify(forged, await signWebhook(`guess-${attempt}`, forged))).toEqual({
        status: 'rejected',
        reason: 'bad_signature',
      });
    }
    expect(subject.loads()).toBe(1);
  });

  it('reloads the secret at most once a minute after a failed signature', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let current = SECRET;
    const subject = gate({ secret: () => current });
    const first = subject.body();
    await subject.verify(first, await signWebhook(SECRET, first));

    current = 'a-new-secret';
    const renewed = subject.body();
    const signature = await signWebhook(current, renewed);
    expect((await subject.verify(renewed, signature)).status).toBe('rejected');
    expect(subject.loads()).toBe(1);

    subject.advance(61_000);
    const later = subject.body();
    expect(await subject.verify(later, await signWebhook(current, later))).toEqual({
      status: 'refresh',
    });
    expect(subject.loads()).toBe(2);
    const forged = subject.body();
    await subject.verify(forged, await signWebhook('guess', forged));
    expect(subject.loads()).toBe(2);
  });

  it('reloads a rotated secret after its TTL, without a failed signature', async () => {
    let current = SECRET;
    const subject = gate({ secret: () => current });
    const first = subject.body();
    expect(await subject.verify(first, await signWebhook(SECRET, first))).toEqual({
      status: 'refresh',
    });
    expect(subject.loads()).toBe(1);

    current = 'a-rotated-secret';
    subject.advance(WEBHOOK_SECRET_TTL_MS - 1);
    const before = subject.body();
    expect(await subject.verify(before, await signWebhook(SECRET, before))).toEqual({
      status: 'refresh',
    });
    expect(subject.loads()).toBe(1);

    subject.advance(1);
    const after = subject.body();
    expect(await subject.verify(after, await signWebhook(current, after))).toEqual({
      status: 'refresh',
    });
    expect(subject.loads()).toBe(2);
  });

  it('loads once per concurrent first request and retries a failed load a minute later', async () => {
    let failing = true;
    const subject = gate({ failLoads: () => failing });
    const body = subject.body();
    const signature = await signWebhook(SECRET, body);
    // No request waits on another request's load: each one without a key makes its own.
    const results = await Promise.allSettled([
      subject.verify(body, signature),
      subject.verify(body, signature),
      subject.verify(body, signature),
    ]);
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(subject.loads()).toBe(3);
    await expect(subject.verify(body, signature)).rejects.toThrow('less than a reload interval');
    expect(subject.loads()).toBe(3);

    failing = false;
    subject.advance(61_000);
    const later = subject.body();
    expect((await subject.verify(later, await signWebhook(SECRET, later))).status).toBe('refresh');
    expect(subject.loads()).toBe(4);
  });

  it('keeps the loaded key when a reload after a failed signature fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let failing = false;
    const subject = gate({ failLoads: () => failing });
    const first = subject.body();
    expect((await subject.verify(first, await signWebhook(SECRET, first))).status).toBe('refresh');

    failing = true;
    subject.advance(61_000);
    const forged = subject.body();
    await expect(subject.verify(forged, await signWebhook('guess', forged))).rejects.toThrow(
      'refresher unavailable'
    );
    expect(subject.loads()).toBe(2);

    const genuine = subject.body();
    expect(await subject.verify(genuine, await signWebhook(SECRET, genuine))).toEqual({
      status: 'refresh',
    });
    expect(subject.loads()).toBe(2);
  });

  it('answers 503 instead of rejecting a rotated secret when its reload fails', async () => {
    let current = SECRET;
    let failing = false;
    const subject = gate({ secret: () => current, failLoads: () => failing });
    const first = subject.body();
    expect((await subject.verify(first, await signWebhook(SECRET, first))).status).toBe('refresh');

    // The secret rotates while the refresher is down: the only key held is the retired one.
    current = 'a-rotated-secret';
    failing = true;
    subject.advance(WEBHOOK_SECRET_TTL_MS);
    const rotated = subject.body();
    await expect(subject.verify(rotated, await signWebhook(current, rotated))).rejects.toThrow(
      'refresher unavailable'
    );
    expect(subject.loads()).toBe(2);

    // A signature the held key proves still verifies: only an unprovable one becomes a 503.
    const genuine = subject.body();
    expect(await subject.verify(genuine, await signWebhook(SECRET, genuine))).toEqual({
      status: 'refresh',
    });
    expect(subject.loads()).toBe(2);
  });

  it('answers 503 to a second rotated delivery during the reload cooldown, without a load', async () => {
    let current = SECRET;
    let failing = false;
    const subject = gate({ secret: () => current, failLoads: () => failing });
    const first = subject.body();
    expect((await subject.verify(first, await signWebhook(SECRET, first))).status).toBe('refresh');

    current = 'a-rotated-secret';
    failing = true;
    subject.advance(WEBHOOK_SECRET_TTL_MS);
    const rotated = subject.body();
    await expect(subject.verify(rotated, await signWebhook(current, rotated))).rejects.toThrow(
      'refresher unavailable'
    );
    expect(subject.loads()).toBe(2);

    // The sender retries 30 seconds later, still inside the one-minute reload cooldown: the held
    // key can no more prove the rotated secret than before, so it answers 503 again, and the
    // cooldown spends no second refresher call.
    subject.advance(30_000);
    const retried = subject.body();
    await expect(subject.verify(retried, await signWebhook(current, retried))).rejects.toThrow(
      'refresher unavailable'
    );
    expect(subject.loads()).toBe(2);
  });

  it('retries a failed first load from one request a minute; the others answer 503', async () => {
    let failing = true;
    const subject = gate({ failLoads: () => failing });
    const body = subject.body();
    const signature = await signWebhook(SECRET, body);
    await expect(subject.verify(body, signature)).rejects.toThrow('refresher unavailable');
    expect(subject.loads()).toBe(1);

    subject.advance(61_000);
    const later = subject.body();
    const laterSignature = await signWebhook(SECRET, later);
    const retries = await Promise.allSettled([
      subject.verify(later, laterSignature),
      subject.verify(later, laterSignature),
      subject.verify(later, laterSignature),
    ]);
    expect(
      retries.map(result => (result.status === 'rejected' ? String(result.reason) : 'answered'))
    ).toEqual([
      'Error: refresher unavailable',
      'Error: webhook secret load failed less than a reload interval ago',
      'Error: webhook secret load failed less than a reload interval ago',
    ]);
    expect(subject.loads()).toBe(2);

    failing = false;
    subject.advance(61_000);
    const recovered = subject.body();
    expect(await subject.verify(recovered, await signWebhook(SECRET, recovered))).toEqual({
      status: 'refresh',
    });
    expect(subject.loads()).toBe(3);
  });

  it('refuses a missing signature and a stale timestamp, and ignores another environment', async () => {
    const subject = gate();
    const body = subject.body();
    expect(await subject.verify(body, null)).toEqual({ status: 'rejected', reason: 'malformed' });

    const old = webhookBody({ timestamp: Date.now() - 6 * 60 * 1000 });
    expect(await subject.verify(old, await signWebhook(SECRET, old))).toEqual({
      status: 'rejected',
      reason: 'stale',
    });

    const otherEnvironment = webhookBody({ timestamp: Date.now(), environment: 'production' });
    expect(
      await subject.verify(otherEnvironment, await signWebhook(SECRET, otherEnvironment))
    ).toEqual({
      status: 'ignored',
      reason: 'other_scope',
    });
    expect(subject.loads()).toBe(1);
  });
});
