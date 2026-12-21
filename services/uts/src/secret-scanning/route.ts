import { parseBotKey, parsePat } from '@kilocode/verify';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { readBoundedBody } from '@kilocode/worker-utils';
import { base64url } from 'jose';
import { z } from 'zod';
import type { WaitUntil } from '../db/client';
import { BODY_DEADLINE_MS } from '../request-body';
import { jsonResponse } from '../responses';
import type { FeedEntry } from '../revocation/entries';
import type { FeedPublish } from '../revocation/publish';
import { anonymousWriter, requestNetwork } from '../signin/network';
import { type Window, windowRetryAfter } from '../windows';
import {
  type KeyLookup,
  MAX_KEY_IDENTIFIER_LENGTH,
  MAX_SIGNATURE_LENGTH,
  verifyGithubSignature,
} from './github-keys';
import type { Leak, LeakOutcome, LeakRevocation } from './store';

/**
 * GitHub's secret scanning partner endpoint (docs.github.com, "Secret scanning partner program"):
 * GitHub POSTs a signed JSON array of `{ token, type, url, source }` for every `kilo_pat_` or
 * `kilo_bot_` value it finds in public content. The signature over the raw body is checked before
 * anything is parsed; each offline-valid credential stored under its SHA-256 is revoked and
 * published to the revocation feed; the answer labels each match by its SHA-256
 * (`{ token_hash, token_type, label }`). A raw value is never logged, stored or answered.
 */
export const GITHUB_SECRET_SCANNING_PATH = '/webhooks/github/secret-scanning';

/** GitHub batches many matches into one request; a large batch must not be refused whole. */
export const MAX_ALERT_BODY_BYTES = 1024 * 1024;
export const MAX_ALERTS = 2048;
/** Requests one network (IPv4 address or IPv6 /48) may send an isolate a minute. */
export const ALERT_REQUESTS_PER_MINUTE = 60;
const RETRY_AFTER_SECONDS = '5';
/**
 * Notices one request delivers after its answer at most, each a claim, a mail call and a finish:
 * a large batch never bursts its subrequests, and the minute cron delivers the pending rest.
 */
export const MAX_IMMEDIATE_NOTICES = 20;
const KNOWN_SOURCE = /^[a-z_]{1,40}$/;

const AlertsSchema = z
  .array(
    z.object({
      token: z.string().min(1).max(1024),
      type: z.string().min(1).max(256),
      url: z.string().max(8192).nullish(),
      source: z.string().max(256).nullish(),
    })
  )
  .min(1)
  .max(MAX_ALERTS);

export type SecretScanningLabel = 'true_positive' | 'false_positive';
export type SecretScanningAnswer = {
  token_hash: string;
  token_type: string;
  label: SecretScanningLabel;
};

export type SecretScanningDeps = {
  environment: UtsEnvironment;
  /** GitHub's partner key named by `Github-Public-Key-Identifier`. */
  publicKey(identifier: string): Promise<KeyLookup>;
  /** Null until the identity store is bound: a valid alert then answers 503 and GitHub retries. */
  store: { revoke: LeakRevocation; publish: FeedPublish } | null;
  /** This isolate's request windows per network. */
  windows: Map<string, Window>;
  /**
   * Push and email of one `credential_leaked` notice, after the answer; null where no notice
   * provider is wired, and the minute cron settles the pending row.
   */
  deliverNotice: ((noticeId: string) => Promise<void>) | null;
  context: WaitUntil;
};

const unauthorized = () => jsonResponse({ error: 'invalid_signature' }, 401);
const unavailable = () =>
  jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': RETRY_AFTER_SECONDS });

type Classified =
  | { kind: 'malformed'; tokenHash: string; tokenType: string }
  | { kind: 'leak'; tokenHash: string; tokenType: string; leak: Leak };

/** The offline check and the in-memory hash of one match; the raw value goes no further. */
async function classify(alert: z.infer<typeof AlertsSchema>[number]): Promise<Classified> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(alert.token))
  );
  const tokenHash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  const kind = parsePat(alert.token).ok ? 'pat' : parseBotKey(alert.token).ok ? 'bot_key' : null;
  if (kind === null) return { kind: 'malformed', tokenHash, tokenType: alert.type };
  const source = alert.source && KNOWN_SOURCE.test(alert.source) ? alert.source : 'unknown';
  return {
    kind: 'leak',
    tokenHash,
    tokenType: alert.type,
    leak: {
      kind,
      hash: digest,
      reference: base64url.encode(digest).slice(0, 8),
      source,
    },
  };
}

export async function handleGithubSecretScanning(
  request: Request,
  deps: SecretScanningDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const url = new URL(request.url);
  const loopbackDevelopment =
    deps.environment === 'development' &&
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === 'localhost');
  if ((url.protocol !== 'https:' && !loopbackDevelopment) || url.search) {
    return jsonResponse({ error: 'invalid_request' }, 400);
  }
  const network = anonymousWriter(requestNetwork(request).clientIp) ?? 'unknown';
  const retryAfter = windowRetryAfter(deps.windows, ALERT_REQUESTS_PER_MINUTE, network, Date.now());
  if (retryAfter !== null) {
    return jsonResponse({ error: 'rate_limited' }, 429, { 'Retry-After': String(retryAfter) });
  }
  const keyId = request.headers.get('github-public-key-identifier');
  const signature = request.headers.get('github-public-key-signature');
  if (
    keyId === null ||
    signature === null ||
    keyId.length === 0 ||
    keyId.length > MAX_KEY_IDENTIFIER_LENGTH ||
    signature.length === 0 ||
    signature.length > MAX_SIGNATURE_LENGTH
  ) {
    return unauthorized();
  }
  if (Number(request.headers.get('content-length')) > MAX_ALERT_BODY_BYTES) {
    return jsonResponse({ error: 'payload_too_large' }, 413);
  }
  if (request.body === null) return jsonResponse({ error: 'invalid_request' }, 400);
  const read = await readBoundedBody(request.body, MAX_ALERT_BODY_BYTES, {
    deadlineMs: BODY_DEADLINE_MS,
    signal: request.signal,
  });
  if (!read.ok) {
    return read.reason === 'too_large'
      ? jsonResponse({ error: 'payload_too_large' }, 413)
      : unavailable();
  }
  const key = await deps.publicKey(keyId);
  if (key.status === 'unavailable') return unavailable();
  if (key.status === 'unknown') return unauthorized();
  if (!(await verifyGithubSignature(key.key, signature, read.bytes))) return unauthorized();

  let alerts: z.infer<typeof AlertsSchema>;
  try {
    const parsed = AlertsSchema.safeParse(JSON.parse(new TextDecoder().decode(read.bytes)));
    if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
    alerts = parsed.data;
  } catch {
    return jsonResponse({ error: 'invalid_request' }, 400);
  }

  const classified = await Promise.all(alerts.map(classify));
  const leaks = classified.flatMap(entry => (entry.kind === 'leak' ? [entry.leak] : []));
  let outcomes: LeakOutcome[] = [];
  if (leaks.length > 0) {
    if (deps.store === null) return unavailable();
    outcomes = await deps.store.revoke(leaks);
    const entries: FeedEntry[] = outcomes.flatMap(outcome => outcome.feedEntries);
    // A revocation that committed but reached no feed object is answered 503: GitHub's retry
    // finds it `already_revoked` and republishes its live entry. An empty batch writes nothing.
    if ((await deps.store.publish(entries)) === 'unpublished') return unavailable();
    const deliver = deps.deliverNotice;
    if (deliver !== null) {
      const noticeIds = outcomes.flatMap(({ noticeId }) => (noticeId === null ? [] : [noticeId]));
      for (const noticeId of noticeIds.slice(0, MAX_IMMEDIATE_NOTICES)) {
        deps.context.waitUntil(
          deliver(noticeId).catch((error: unknown) => {
            console.error(
              JSON.stringify({
                event: 'uts.secret_scanning.notice_failed',
                error: error instanceof Error ? error.name : 'unknown',
              })
            );
          })
        );
      }
    }
    // The leaks that did commit stand and are published; GitHub's retry of the batch finds them
    // `already_revoked` and tries the failed ones again.
    if (outcomes.some(outcome => outcome.status === 'failed')) {
      console.error(
        JSON.stringify({
          event: 'uts.secret_scanning.leaks_failed',
          failed: outcomes.filter(outcome => outcome.status === 'failed').length,
          leaks: leaks.length,
        })
      );
      return unavailable();
    }
  }

  let next = 0;
  const answers: SecretScanningAnswer[] = classified.map(entry => {
    if (entry.kind === 'malformed') {
      return { token_hash: entry.tokenHash, token_type: entry.tokenType, label: 'false_positive' };
    }
    const outcome = outcomes[next++];
    return {
      token_hash: entry.tokenHash,
      token_type: entry.tokenType,
      label: outcome?.status === 'not_found' ? 'false_positive' : 'true_positive',
    };
  });
  console.log(
    JSON.stringify({
      event: 'uts.secret_scanning.processed',
      alerts: alerts.length,
      malformed: classified.length - leaks.length,
      revoked: outcomes.filter(outcome => outcome.status === 'revoked').length,
      alreadyRevoked: outcomes.filter(outcome => outcome.status === 'already_revoked').length,
      notFound: outcomes.filter(outcome => outcome.status === 'not_found').length,
    })
  );
  return jsonResponse(answers, 200);
}
