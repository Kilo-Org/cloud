import { z } from 'zod';
import { WEBHOOK_KEY_RELOAD_MS, WEBHOOK_MAX_SKEW_MS } from '../constants';

/**
 * How long a loaded webhook secret serves before a later request loads it again: a warm isolate
 * picks a rotation up without waiting for a bad signature to trigger the reload.
 */
export const WEBHOOK_SECRET_TTL_MS = 5 * 60 * 1000;

/**
 * Infisical signs a webhook as `x-infisical-signature: t=<ms>;<hex HMAC-SHA256 of the body>`, keyed
 * by the webhook's secret string, and the body's `timestamp` equals `t`.
 * https://infisical.com/docs/documentation/platform/webhooks
 */
const SIGNATURE = /^t=(\d{1,16});([0-9a-f]{64})$/;

export type ParsedWebhookSignature = { timestamp: number; digest: string };

/**
 * Parses an `x-infisical-signature` header with the canonical format, returning null when it does
 * not match. Shared by the HTTP prefilter and the verifier so a format change cannot drift.
 */
export function parseWebhookSignature(signature: string | null): ParsedWebhookSignature | null {
  const match = SIGNATURE.exec(signature ?? '');
  return match === null ? null : { timestamp: Number(match[1]), digest: match[2] };
}

const PayloadSchema = z.object({
  event: z.string(),
  project: z.object({
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    environment: z.string(),
  }),
  timestamp: z.number().int(),
});

export type WebhookOutcome =
  | { status: 'refresh' }
  | { status: 'ignored'; reason: 'other_event' | 'other_scope' }
  | { status: 'rejected'; reason: 'bad_signature' | 'stale' | 'malformed' };

/** Imports the webhook secret the way Infisical uses it: the UTF-8 bytes of the string. */
export async function importWebhookKey(secret: string): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
}

function hexBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Verifies one `secrets.modified` webhook for this environment. The signature check runs before
 * the body is parsed, and a timestamp more than five minutes from now is refused (design 4.2).
 */
export async function verifyWebhook(input: {
  body: string;
  signature: string | null;
  key: CryptoKey;
  now: number;
  projectId: string;
  environmentSlug: string;
}): Promise<WebhookOutcome> {
  const parsed = parseWebhookSignature(input.signature);
  if (parsed === null) return { status: 'rejected', reason: 'malformed' };
  const signedAt = parsed.timestamp;
  // Stale is refused before the HMAC: a replayed old delivery costs no crypto and no reload.
  if (Math.abs(input.now - signedAt) > WEBHOOK_MAX_SKEW_MS) {
    return { status: 'rejected', reason: 'stale' };
  }
  const valid = await crypto.subtle.verify(
    'HMAC',
    input.key,
    hexBytes(parsed.digest),
    new TextEncoder().encode(input.body)
  );
  if (!valid) return { status: 'rejected', reason: 'bad_signature' };

  let document: unknown;
  try {
    document = JSON.parse(input.body);
  } catch {
    return { status: 'rejected', reason: 'malformed' };
  }
  const payload = PayloadSchema.safeParse(document);
  if (!payload.success || payload.data.timestamp !== signedAt) {
    return { status: 'rejected', reason: 'malformed' };
  }
  if (payload.data.event !== 'secrets.modified')
    return { status: 'ignored', reason: 'other_event' };
  const projectId = payload.data.project.workspaceId ?? payload.data.project.projectId;
  if (projectId !== input.projectId || payload.data.project.environment !== input.environmentSlug) {
    return { status: 'ignored', reason: 'other_scope' };
  }
  return { status: 'refresh' };
}

/**
 * Per-request inputs: the caller's own secret reader and scope. They are never captured, so a
 * request that first filled the gate leaves no env or config bound to a later request.
 */
export type WebhookRequest = {
  loadSecret: () => Promise<string>;
  projectId: string;
  environmentSlug: string;
};

/**
 * Verifies webhooks in the Worker, so only a verified `secrets.modified` costs a refresher hop.
 * Only plain data crosses requests (the imported key and load times), never a promise: workerd
 * ties a promise to the request that created it, so a request awaiting another request's pending
 * load stalls when that request ends first. A request that finds no key loads the secret itself,
 * so concurrent first requests in a cold isolate each make one load. A loaded secret serves for
 * `WEBHOOK_SECRET_TTL_MS`; after that one request per `WEBHOOK_KEY_RELOAD_MS` loads it again, and
 * the others keep the key already loaded. A signature that fails is checked again against a
 * freshly loaded secret, and a failed first load is retried by one request, each at most once per
 * `WEBHOOK_KEY_RELOAD_MS`; requests meanwhile answer 503. A failed reload keeps the key already
 * loaded and is remembered for that interval: a delivery the held key cannot prove answers 503,
 * so a rotated secret is retried rather than dropped, while one the held key does prove verifies.
 */
export class WebhookGate {
  /** The newest loaded key, by the time its load started. */
  private loaded: { key: CryptoKey; at: number } | null = null;
  /** When the latest load started, whatever its outcome. */
  private lastLoadAt: number | null = null;
  /** When the latest failed load started while no key was loaded; null once one is. */
  private failedAt: number | null = null;
  /** Highest load sequence that failed; `failedSeq > loadedSeq` iff a newer load than `loaded` failed. */
  private failedSeq = 0;
  /** The error that `failedSeq` threw, answered as 503 until a load with `seq >= failedSeq` succeeds. */
  private reloadError: unknown = null;
  /** Monotonic sequence of load starts, breaking equal-millisecond ties cleanly. */
  private loadSeq = 0;
  /** Sequence number of the currently installed `loaded` key. */
  private loadedSeq = 0;
  constructor(private readonly options: { now: () => number }) {}

  /**
   * Throws when verification cannot decide whether the signature is valid, and the caller answers
   * 503: when no secret is held and the load fails or is cooling down; when a bad-signature reload
   * fails; or on a signature mismatch while a newer load is in flight or has failed, or the held
   * key is past its TTL.
   */
  async verify(
    body: string,
    signature: string | null,
    request: WebhookRequest
  ): Promise<WebhookOutcome> {
    const now = this.options.now();
    // A malformed or stale signature header is refused without loading the secret, so
    // garbage deliveries to a cold isolate cost no manager read.
    const header = parseWebhookSignature(signature);
    if (header === null) return { status: 'rejected', reason: 'malformed' };
    if (Math.abs(now - header.timestamp) > WEBHOOK_MAX_SKEW_MS) {
      return { status: 'rejected', reason: 'stale' };
    }
    let key = await this.currentKey(now, request.loadSecret);
    let outcome = await this.check(body, signature, key, now, request);
    if (outcome.status !== 'rejected' || outcome.reason !== 'bad_signature') return outcome;
    let reloaded = false;
    if (this.mayReload(now)) {
      reloaded = true;
      key = await this.load(now, request.loadSecret);
      outcome = await this.check(body, signature, key, now, request);
      if (outcome.status !== 'rejected' || outcome.reason !== 'bad_signature') return outcome;
    }
    // A peer request may have installed a newer key while `check()` was running: recheck until
    // the currently installed key has been tested.
    while (this.loaded !== null && this.loaded.key !== key) {
      key = this.loaded.key;
      outcome = await this.check(body, signature, key, now, request);
      if (outcome.status !== 'rejected' || outcome.reason !== 'bad_signature') return outcome;
    }
    // A load newer than `loaded` is in flight, cancelled in-flight (heals on next reload window),
    // or failed, or the held key is past its TTL: the refusal cannot prove the signature is wrong,
    // so answer 503 for retry instead of 401.
    const stale = this.loaded !== null && now - this.loaded.at >= WEBHOOK_SECRET_TTL_MS;
    if (this.loadSeq > this.loadedSeq || stale) {
      throw this.reloadError ?? new Error('webhook secret reload is in progress or cooling down');
    }
    if (reloaded) {
      console.warn('sts: manager webhook signature does not match the current secret', {
        environment: request.environmentSlug,
      });
    }
    return outcome;
  }

  /**
   * The key to check with: the loaded one while it is fresh, otherwise a freshly loaded one. Past
   * the TTL, one request per reload interval loads again; the others keep the loaded key, and a
   * failed load does too, so a refresher outage does not stop a webhook the current secret signs.
   * A failed reload is remembered for the bad-signature path, which only a refusal reads.
   */
  private async currentKey(now: number, loadSecret: () => Promise<string>): Promise<CryptoKey> {
    const loaded = this.loaded;
    if (loaded === null) return await this.firstKey(now, loadSecret);
    if (now - loaded.at < WEBHOOK_SECRET_TTL_MS || !this.mayReload(now)) return loaded.key;
    try {
      return await this.load(now, loadSecret);
    } catch {
      return loaded.key;
    }
  }

  private async firstKey(now: number, loadSecret: () => Promise<string>): Promise<CryptoKey> {
    // Measured from the latest load start, which `load` sets before it awaits: once a retry has
    // started, requests arriving alongside it answer 503 instead of each making their own load.
    if (
      this.failedAt !== null &&
      now - (this.lastLoadAt ?? this.failedAt) < WEBHOOK_KEY_RELOAD_MS
    ) {
      throw new Error('webhook secret load failed less than a reload interval ago');
    }
    return await this.load(now, loadSecret);
  }

  private mayReload(now: number): boolean {
    return this.lastLoadAt === null || now - this.lastLoadAt >= WEBHOOK_KEY_RELOAD_MS;
  }

  /** Loads in the calling request and stores the outcome from that request's own continuation. */
  private async load(now: number, loadSecret: () => Promise<string>): Promise<CryptoKey> {
    const seq = ++this.loadSeq;
    this.lastLoadAt = Math.max(this.lastLoadAt ?? now, now);
    let key: CryptoKey;
    try {
      key = await importWebhookKey(await loadSecret());
    } catch (error) {
      if (this.loaded === null) {
        this.failedAt = Math.max(this.failedAt ?? now, now);
      }
      if (seq > this.loadedSeq && seq > this.failedSeq) {
        // A load strictly newer than the installed key failed: a refusal may be a rotated key.
        this.failedSeq = seq;
        this.reloadError = error;
      }
      // If a newer load already installed a fresh key while this older load failed, serve it.
      if (this.loaded !== null && seq < this.loadedSeq) {
        return this.loaded.key;
      }
      throw error;
    }
    if (seq > this.loadedSeq) {
      this.loaded = { key, at: now };
      this.loadedSeq = seq;
      this.failedAt = null;
      if (this.loadedSeq >= this.failedSeq) {
        this.reloadError = null;
      }
    }
    return this.loaded?.key ?? key;
  }

  private check(
    body: string,
    signature: string | null,
    key: CryptoKey,
    now: number,
    request: WebhookRequest
  ): Promise<WebhookOutcome> {
    return verifyWebhook({
      body,
      signature,
      key,
      now,
      projectId: request.projectId,
      environmentSlug: request.environmentSlug,
    });
  }
}
