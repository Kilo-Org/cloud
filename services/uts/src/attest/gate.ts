import {
  KILO_MOBILE_CLIENT_ID,
  UTS_ATTESTATION_PARAMS,
  UTS_ATTESTATION_REFUSAL_HEADER,
  UTS_MAX_ATTESTATION_CHARS,
  UtsAttestationTypeSchema,
  type UtsAttestationType,
  type UtsEnvironment,
  type UtsKeylessAttestationType,
  attestationChallengeInput,
  emailStartAttestationChallengeInput,
  isKeylessAttestationType,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import type { UtsConfig } from '../env';
import type { UtsSecrets } from '../secrets';
import { oauthError, temporarilyUnavailable } from '../oauth/errors';
import type { Params } from '../oauth/params';
import { emailStartPlayDecodeAllowed } from '../signin/limits';
import { verifyAssertion, verifyKeyAttestation } from './app-attest';
import {
  ATTEST_VAR_NAMES,
  type AttestEnv,
  type AttestProblem,
  type AttestationSettings,
  attestationPolicy,
  readAttestationConfig,
} from './config';
import {
  type PlayDecode,
  type PlayIntegrityFederatedBinding,
  checkPlayVerdict,
  playIntegrityDecoder,
} from './play-integrity';
import type {
  AttestationAccess,
  ClaimInput,
  ClaimResult,
  SettleInput,
  SettleOutcome,
} from './store';

/**
 * The attestation step of a `kilo-mobile` code exchange (design 5.5, decision Q67), between the
 * DPoP check and the exchange statement:
 *
 * 1. Read the attestation parameters; a malformed one ends the request before any statement.
 * 2. Claim the code's attestation (`claimCodeAttestation` in `src/attest/statements.ts`), which first checks the code
 *    against the request, so a request without a valid code reaches no verifier and no Google
 *    call. A Play Integrity claim and its decode reservation commit in one transaction
 *    (`claimPlayCodeAttestation`); an attested code skips the verification: an exchange retry
 *    decodes nothing again.
 * 3. Verify: App Attest in the Worker; Play Integrity through one `decodeIntegrityToken` call,
 *    after one decode of the code's account, of the client's network (the shared unknown-network
 *    budget when no connecting address is present), and of the whole exchange is reserved for
 *    today's Pacific day (a spent budget rolls the claim back and answers `slow_down`).
 * 4. Settle the claim (`settleCodeAttestation` in `src/attest/statements.ts`): attested, refused (the code is then
 *    dead), or released after a retryable failure.
 *
 * Within an isolate a second request for the same code waits for nothing: it is refused before
 * its first await while the first one verifies, and across isolates the claim does the same.
 */

export type AttestationGateDeps = {
  environment: UtsEnvironment;
  settings: AttestationSettings;
  decode: PlayDecode;
  store: AttestationAccess;
  /** Ends a request session's held store connection before external HTTP calls. */
  releaseStore?: () => void;
  /** The codes whose attestation this isolate verifies now, with when each attempt started. */
  inFlight: Map<string, InFlightAttestation>;
  now: () => number;
};

/**
 * How long an isolate holds a code in `inFlight`: the durable claim lease enforced by
 * `guard_attestation_claim` and `claimCodeAttestation`.
 */
export const ATTESTATION_IN_FLIGHT_LEASE_MS = 15_000;

export type InFlightAttestation = { startedAt: number };

/**
 * `unattested_development` carries the store for the exempt statement, which the exchange
 * statement's backstop needs before it consumes the code (migration 0017). `unavailable`: the
 * attestation key could not be read from STS; the code exchange answers a retryable 503.
 */
export type AttestationService =
  | { kind: 'refused'; problems: readonly AttestProblem[] }
  | { kind: 'unattested_development'; store: AttestationAccess }
  | { kind: 'unavailable' }
  | { kind: 'verified'; gate: AttestationGateDeps };

/** Codes in verification, per isolate. */
const inFlight = new Map<string, InFlightAttestation>();

type IsolatePolicy =
  | { kind: 'refused'; problems: readonly AttestProblem[] }
  | { kind: 'unattested_development' }
  | { kind: 'unavailable' }
  | { kind: 'verified'; settings: AttestationSettings; decode: PlayDecode };

/**
 * The policy and its decode port, per isolate, for the raw attestation values they came from: the
 * config (a JSON key file and a digest list) is parsed once, not per request.
 */
let isolatePolicy: {
  key: string;
  binding: PlayIntegrityFederatedBinding | null;
  policy: IsolatePolicy;
} | null = null;

function policyOf(env: AttestEnv, secrets: UtsSecrets, environment: UtsEnvironment): IsolatePolicy {
  const binding =
    typeof env.PLAY_INTEGRITY_GCP?.fetch === 'function' ? env.PLAY_INTEGRITY_GCP : null;
  const key = JSON.stringify([
    environment,
    ...ATTEST_VAR_NAMES.map(name => env[name] ?? null),
    binding !== null
      ? { federated: true }
      : secrets.status === 'read'
        ? (secrets.values.ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY ?? null)
        : { unavailable: true },
  ]);
  if (isolatePolicy?.key === key && isolatePolicy.binding === binding) return isolatePolicy.policy;
  const policy = attestationPolicy(readAttestationConfig(env, secrets, environment), environment);
  let resolved: IsolatePolicy;
  if (policy.kind === 'verified') {
    const { play } = policy.settings;
    resolved = {
      kind: 'verified',
      settings: policy.settings,
      decode: playIntegrityDecoder({
        auth: play.auth,
        packageName: play.expectation.packageName,
        endpoints: play.endpoints,
        fetcher: (url, init) => fetch(url, init),
        now: Date.now,
      }),
    };
  } else {
    resolved = policy;
  }
  isolatePolicy = { key, binding, policy: resolved };
  return resolved;
}

/** The attestation service of an environment whose identity store is bound. */
export function attestationService(
  env: AttestEnv,
  secrets: UtsSecrets,
  config: UtsConfig,
  store: AttestationAccess
): AttestationService {
  const policy = policyOf(env, secrets, config.environment);
  if (policy.kind === 'refused' || policy.kind === 'unavailable') return policy;
  if (policy.kind === 'unattested_development') return { kind: 'unattested_development', store };
  return {
    kind: 'verified',
    gate: {
      environment: config.environment,
      settings: policy.settings,
      decode: policy.decode,
      store,
      releaseStore: store.release,
      inFlight,
      now: Date.now,
    },
  };
}

type Proof =
  | { type: 'app_attest_key'; keyId: Uint8Array; payload: Uint8Array }
  | { type: 'app_attest_assertion'; keyId: Uint8Array; payload: Uint8Array }
  | { type: 'play_integrity'; token: string }
  | { type: 'e2e_ed25519'; signature: Uint8Array };

function isKeylessProof(
  proof: Proof
): proof is Extract<Proof, { type: UtsKeylessAttestationType }> {
  return isKeylessAttestationType(proof.type);
}

const ED25519_SIGNATURE_BYTES = 64;
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/;
/**
 * A Play Integrity token is either a classic compact JWE (five base64url segments) or an opaque
 * Standard Integrity token: in both, non-empty base64url segments joined by single dots.
 * Google's `decodeIntegrityToken` decides whether the ciphertext is genuine, but the shape is
 * checked here so an arbitrary string never spends a decode of the shared Play Integrity quota.
 */
const INTEGRITY_TOKEN = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
/** The shortest token the shape check admits; a real token is far longer. */
const INTEGRITY_TOKEN_MIN_CHARS = 40;
const KEY_ID_BYTES = 32;

function malformed(): Response {
  return oauthError('invalid_request', 400, 'the attestation parameters are malformed');
}

/** One proof's values, or null when they cannot be one: the token path and the JSON body share it. */
function proofOf(type: unknown, value: string, keyId: string | null): Proof | null {
  const kind = UtsAttestationTypeSchema.safeParse(type);
  if (!kind.success || value.length === 0 || value.length > UTS_MAX_ATTESTATION_CHARS) return null;
  if (kind.data === 'play_integrity') {
    if (
      keyId !== null ||
      value.length < INTEGRITY_TOKEN_MIN_CHARS ||
      !INTEGRITY_TOKEN.test(value)
    ) {
      return null;
    }
    return { type: 'play_integrity', token: value };
  }
  if (kind.data === 'e2e_ed25519') {
    if (keyId !== null || !BASE64URL.test(value)) return null;
    const signature = new Uint8Array(Buffer.from(value, 'base64url'));
    if (signature.length !== ED25519_SIGNATURE_BYTES) return null;
    return { type: 'e2e_ed25519', signature };
  }
  if (keyId === null || !BASE64.test(keyId) || !BASE64.test(value)) return null;
  const keyIdBytes = new Uint8Array(Buffer.from(keyId, 'base64'));
  const payload = new Uint8Array(Buffer.from(value, 'base64'));
  if (keyIdBytes.length !== KEY_ID_BYTES || payload.length === 0) return null;
  return { type: kind.data, keyId: keyIdBytes, payload };
}

/** The attestation the request carries; null when it carries none. */
function readProof(params: Params): Proof | null | Response {
  const type = params.one(UTS_ATTESTATION_PARAMS.type);
  const proof = params.one(UTS_ATTESTATION_PARAMS.proof);
  const keyId = params.one(UTS_ATTESTATION_PARAMS.keyId);
  if (type.status === 'absent' && proof.status === 'absent' && keyId.status === 'absent') {
    return null;
  }
  if (type.status !== 'present' || proof.status !== 'present' || keyId.status === 'repeated') {
    return malformed();
  }
  const read = proofOf(type.value, proof.value, keyId.status === 'present' ? keyId.value : null);
  return read ?? malformed();
}

/** The code exchange the attestation is bound to, as the token request and its proof name it. */
export type AttestedCode = {
  code: string;
  codeHash: Uint8Array;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  dpopJkt: Uint8Array;
  /** The connecting address, for the per-network Play decode budget; null without one. */
  clientIp?: string | null;
};

/** `exchange`: run the exchange statement; otherwise the answer. */
export type GateOutcome = { status: 'exchange' } | Response;

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/**
 * The challenge (lowercase hex, Play Integrity's request hash as is) and `SHA-256(UTF-8(challenge))`
 * (App Attest's client data hash). `input` is the domain-separated text: a code's own label or the
 * email start's, so the two proofs can never be replayed on each other.
 */
async function challengeOf(input: string): Promise<AttestationChallenge> {
  const encoder = new TextEncoder();
  const challenge = Buffer.from(await sha256(encoder.encode(input))).toString('hex');
  return { challenge, clientDataHash: await sha256(encoder.encode(challenge)) };
}

/** What one proof verified against: the platform's own values for `challengeOf`'s output. */
type AttestationChallenge = { challenge: string; clientDataHash: Uint8Array };

/**
 * The verified meaning of a proof: the key an App Attest attestation certified, the counter an
 * assertion signed, a Play Integrity verdict, a refusal, or Google's own unavailability.
 */
type ProofVerdict =
  | { kind: 'app_attest_key'; publicKey: Uint8Array }
  | { kind: 'app_attest_assertion'; signCount: number }
  | { kind: 'play_integrity' }
  | { kind: 'e2e_ed25519' }
  | { kind: 'refused'; reason: string }
  | { kind: 'released' };

const ATTESTATION_REQUIRED =
  'a device attestation over this code is required; attest a new App Attest key if the stored one is unknown';

async function verifyE2eEd25519(
  signature: Uint8Array,
  challenge: string,
  accountId: string | null,
  clientId: string | null,
  deps: AttestationGateDeps
): Promise<ProofVerdict> {
  const e2e = deps.settings.e2e;
  if (e2e === null) return { kind: 'refused', reason: 'synthetic_disabled' };
  if (clientId !== KILO_MOBILE_CLIENT_ID) {
    return { kind: 'refused', reason: 'synthetic_client_not_allowed' };
  }
  if (accountId === null || !e2e.allowedAccountIds.has(accountId.toLowerCase())) {
    return { kind: 'refused', reason: 'synthetic_account_not_allowed' };
  }
  try {
    const key = await crypto.subtle.importKey(
      'spki',
      e2e.publicKeySpki,
      { name: 'Ed25519' },
      false,
      ['verify']
    );
    const valid = await crypto.subtle.verify(
      'Ed25519',
      key,
      signature,
      new TextEncoder().encode(challenge)
    );
    return valid
      ? { kind: 'e2e_ed25519' }
      : { kind: 'refused', reason: 'synthetic_signature_invalid' };
  } catch {
    return { kind: 'refused', reason: 'synthetic_signature_invalid' };
  }
}

/** Verifies the proof; never throws for anything the client sent. */
async function verifyProof(
  proof: Proof,
  storedKey: { publicKey: Uint8Array; signCount: number } | null,
  target: AttestationChallenge,
  deps: AttestationGateDeps,
  context?: { accountId: string; clientId: string }
): Promise<ProofVerdict> {
  const { challenge, clientDataHash } = target;
  if (proof.type === 'app_attest_key') {
    const result = await verifyKeyAttestation(
      {
        attestation: proof.payload,
        keyId: proof.keyId,
        clientDataHash,
        now: new Date(deps.now()),
      },
      deps.settings.appAttest
    );
    return result.status === 'verified'
      ? { kind: 'app_attest_key', publicKey: result.publicKey }
      : { kind: 'refused', reason: result.reason };
  }
  if (proof.type === 'app_attest_assertion') {
    // The claim returns the stored key for every assertion it claims (migration 0017).
    if (storedKey === null) throw new Error('an assertion claim came without its stored key');
    const result = await verifyAssertion(
      { assertion: proof.payload, publicKey: storedKey.publicKey, clientDataHash },
      deps.settings.appAttest
    );
    return result.status === 'verified'
      ? { kind: 'app_attest_assertion', signCount: result.signCount }
      : { kind: 'refused', reason: result.reason };
  }
  if (proof.type === 'e2e_ed25519') {
    return verifyE2eEd25519(
      proof.signature,
      challenge,
      context?.accountId ?? null,
      context?.clientId ?? null,
      deps
    );
  }
  const decoded = await deps.decode(proof.token);
  if (decoded.status === 'invalid_token') return { kind: 'refused', reason: 'token_invalid' };
  if (decoded.status === 'unavailable') {
    console.error(
      JSON.stringify({ event: 'uts.attestation.play_unavailable', reason: decoded.reason })
    );
    return { kind: 'released' };
  }
  const checked = checkPlayVerdict(
    decoded.verdict,
    { ...deps.settings.play.expectation, requestHash: challenge },
    deps.now()
  );
  return checked.status === 'verified'
    ? { kind: 'play_integrity' }
    : { kind: 'refused', reason: checked.reason };
}

/** A verdict as the code exchange settles it: a verified proof attests the code. */
function settledResult(verdict: ProofVerdict): SettleInput['result'] {
  switch (verdict.kind) {
    case 'app_attest_key':
      return { kind: 'attested', publicKey: verdict.publicKey, signCount: null };
    case 'app_attest_assertion':
      return { kind: 'attested', publicKey: null, signCount: verdict.signCount };
    case 'play_integrity':
    case 'e2e_ed25519':
      return { kind: 'attested', publicKey: null, signCount: null };
    case 'refused':
      return { kind: 'refused', reason: verdict.reason };
    case 'released':
      return { kind: 'released' };
  }
}

const PACIFIC_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** America/Los_Angeles' offset from UTC at `instant`, in milliseconds (negative). */
function pacificOffsetMs(instant: number): number {
  const parts = PACIFIC_CLOCK.formatToParts(instant);
  const field = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find(part => part.type === type)?.value);
  const wall = Date.UTC(
    field('year'),
    field('month') - 1,
    field('day'),
    field('hour'),
    field('minute'),
    field('second')
  );
  return wall - Math.floor(instant / 1000) * 1000;
}

/**
 * The seconds until the next midnight in America/Los_Angeles, when Google's Play Integrity quota
 * and every Play decode budget start a new day, on either side of a daylight saving change.
 */
export function secondsUntilPacificMidnight(now: number): number {
  const day = 86_400_000;
  const offset = pacificOffsetMs(now);
  const nextMidnightWall = (Math.floor((now + offset) / day) + 1) * day;
  // A daylight saving change moves the offset at 2 a.m., never at midnight, so the offset read
  // at the first guess of the midnight instant is that midnight's own.
  const midnight = nextMidnightWall - pacificOffsetMs(nextMidnightWall - offset);
  return Math.max(1, Math.ceil((midnight - now) / 1000));
}

function responseForClaim(claim: Exclude<ClaimResult, { outcome: 'claimed' }>): GateOutcome {
  switch (claim.outcome) {
    case 'attested':
    case 'browser_verified':
    case 'reused':
      return { status: 'exchange' };
    case 'proof_required':
    case 'unknown_key':
      return oauthError('attestation_required', 400, ATTESTATION_REQUIRED);
    case 'busy':
      return temporarilyUnavailable();
    case 'refused':
      return oauthError('invalid_grant', 400, 'the device attestation was refused', {
        [UTS_ATTESTATION_REFUSAL_HEADER]: '1',
      });
    case 'invalid_grant':
      return oauthError('invalid_grant', 400, 'the grant is invalid, expired or revoked');
  }
}

function responseForSettle(outcome: SettleOutcome): GateOutcome {
  switch (outcome) {
    case 'attested':
      return { status: 'exchange' };
    case 'refused':
      return oauthError('invalid_grant', 400, 'the device attestation was refused', {
        [UTS_ATTESTATION_REFUSAL_HEADER]: '1',
      });
    case 'key_known':
      // An attestation of a key UTS holds already: the app uses that key with assertions, or
      // attests a new one; this code stays usable.
      return oauthError('attestation_required', 400, ATTESTATION_REQUIRED);
    case 'released':
    case 'stale':
      return temporarilyUnavailable();
  }
}

async function runGate(
  proof: Proof | null,
  code: AttestedCode,
  deps: AttestationGateDeps
): Promise<GateOutcome> {
  const claimId = crypto.randomUUID();
  const claimInput: ClaimInput = {
    codeHash: code.codeHash,
    clientId: code.clientId,
    redirectUri: code.redirectUri,
    codeChallenge: code.codeChallenge,
    dpopJkt: code.dpopJkt,
    claimId,
    proof:
      proof === null
        ? null
        : {
            type: proof.type,
            keyId: isKeylessProof(proof) ? null : proof.keyId,
          },
  };
  const settleInput = (result: SettleInput['result']): SettleInput => ({
    environment: deps.environment,
    codeHash: code.codeHash,
    claimId,
    result,
  });
  // Lets a retry verify again; a failed release only logs, since the claim's lease expires.
  const release = async () => {
    try {
      await deps.store(store => store.settle(settleInput({ kind: 'released' })));
    } catch (releaseError) {
      console.error(
        JSON.stringify({
          event: 'uts.attestation.release_failed',
          error: releaseError instanceof Error ? releaseError.name : 'unknown',
        })
      );
    }
  };
  const releaseStore = (): void => {
    deps.releaseStore?.();
    deps.store.release?.();
  };
  const logRefusal = (type: Proof['type'], result: SettleInput['result']) => {
    if (result.kind === 'refused') {
      console.error(
        JSON.stringify({ event: 'uts.attestation.refused', type, reason: result.reason })
      );
    }
  };

  if (proof === null || proof.type !== 'play_integrity') {
    // The proof verifies in this isolate, so the claim, verification and settle share one
    // connection; each statement still runs in its own autocommit statement or short transaction.
    let claimSucceeded = false;
    let settling = false;
    try {
      return await deps.store(async store => {
        const claim = await store.claim(claimInput);
        if (claim.outcome !== 'claimed') return responseForClaim(claim);
        // The claim statement answers `proof_required` for a request without an attestation.
        if (proof === null) throw new Error('an attestation was claimed without a proof');
        claimSucceeded = true;
        const verdict = await verifyProof(
          proof,
          claim.storedKey,
          await challengeOf(attestationChallengeInput(code.code)),
          deps,
          { accountId: claim.accountId, clientId: code.clientId }
        );
        const result = settledResult(verdict);
        logRefusal(proof.type, result);
        settling = true;
        return responseForSettle(await store.settle(settleInput(result)));
      });
    } catch (error) {
      if (claimSucceeded && !settling) {
        // The original error answers, whatever the release does.
        releaseStore();
        await release();
      }
      throw error;
    }
  }

  const claim = await deps.store(store =>
    store.claimPlayAttestation(claimInput, code.clientIp ?? null)
  );
  if (claim.outcome === 'budget_exhausted') {
    console.error(JSON.stringify({ event: 'uts.attestation.play_decode_budget' }));
    return oauthError('slow_down', 429, 'the daily device attestation budget is spent', {
      'Retry-After': String(secondsUntilPacificMidnight(deps.now())),
    });
  }
  if (claim.outcome !== 'claimed') return responseForClaim(claim);

  let result: SettleInput['result'];
  try {
    // The budget is reserved atomically with the claim, and its transaction committed, before
    // Google is asked; it is never refunded, so a decode that fails or is refused still counts.
    // Google's decode is an external HTTP call: never hold the store connection across it.
    releaseStore();
    result = settledResult(
      await verifyProof(
        proof,
        claim.storedKey,
        await challengeOf(attestationChallengeInput(code.code)),
        deps,
        { accountId: claim.accountId, clientId: code.clientId }
      )
    );
  } catch (error) {
    // The original error answers, whatever the release does.
    releaseStore();
    await release();
    throw error;
  }
  logRefusal(proof.type, result);
  return responseForSettle(await deps.store(store => store.settle(settleInput(result))));
}

/** The attestation step of one code exchange: `exchange` once the code is attested. */
function pruneInFlight(deps: AttestationGateDeps): void {
  const now = deps.now();
  for (const [key, entry] of deps.inFlight) {
    if (now - entry.startedAt >= ATTESTATION_IN_FLIGHT_LEASE_MS) deps.inFlight.delete(key);
  }
}

export async function attestCodeExchange(
  params: Params,
  code: AttestedCode,
  deps: AttestationGateDeps,
  signal?: AbortSignal
): Promise<GateOutcome> {
  const proof = readProof(params);
  if (proof instanceof Response) return proof;
  pruneInFlight(deps);
  if (signal?.aborted) return temporarilyUnavailable();
  if (deps.inFlight.has(code.code)) return temporarilyUnavailable();
  const entry: InFlightAttestation = { startedAt: deps.now() };
  deps.inFlight.set(code.code, entry);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    signal?.removeEventListener('abort', onAbort);
    if (deps.inFlight.get(code.code) === entry) deps.inFlight.delete(code.code);
  };
  const onAbort = () => release();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await runGate(proof, code, deps);
  } finally {
    release();
  }
}

/** The device proof one native email start carries (packages/uts-contracts `native-signin.ts`). */
export type EmailStartAttestation = {
  type: UtsAttestationType;
  proof: string;
  key_id?: string;
};

/**
 * How one email start's proof ended: `attested` (the start may send mail), `attestation_required`
 * (the app must attest a new key over a fresh challenge), `refused` (the proof is not this device's
 * genuine app), or `retryable` (Google could not be asked; nothing was decided).
 */
export type EmailStartAttestationOutcome =
  | 'attested'
  | 'attestation_required'
  | 'refused'
  | 'retryable'
  /** The project-wide daily Play Integrity decode budget is spent; the start mails nothing. */
  | 'rate_limited';

/**
 * Whether one native email start's proof is structurally a proof at all — the same local
 * shape check `attestEmailStart` runs — so a caller can refuse a malformed proof before
 * charging any durable budget (a shared network's daily attestation allowance) to it.
 */
export function emailStartProofIsWellFormed(attestation: EmailStartAttestation): boolean {
  return proofOf(attestation.type, attestation.proof, attestation.key_id ?? null) !== null;
}

function logEmailStartRefusal(type: UtsAttestationType, reason: string): void {
  console.error(
    JSON.stringify({ event: 'uts.attestation.refused', scope: 'email_start', type, reason })
  );
}

/**
 * Verifies the proof of one native email start against its single-use `email` challenge (design
 * 5.5, decision Q67), registering a new App Attest key or advancing the stored key's counter with
 * the same statements the code exchange uses. The caller consumes the challenge before this runs,
 * so a replayed challenge never reaches Apple or Google. Never throws for anything the client sent.
 */
export async function attestEmailStart(input: {
  attestation: EmailStartAttestation;
  challenge: string;
  deps: AttestationGateDeps;
}): Promise<EmailStartAttestationOutcome> {
  const { deps } = input;
  const proof = proofOf(
    input.attestation.type,
    input.attestation.proof,
    input.attestation.key_id ?? null
  );
  if (proof === null) {
    logEmailStartRefusal(input.attestation.type, 'malformed');
    return 'refused';
  }
  if (proof.type === 'e2e_ed25519') {
    logEmailStartRefusal(input.attestation.type, 'synthetic_not_allowed_for_email_start');
    return 'refused';
  }
  const target = await challengeOf(emailStartAttestationChallengeInput(input.challenge));
  if (proof.type === 'play_integrity') {
    // The unauthenticated start's decodes are budgeted per isolate (a minute) and, durably, per
    // project and day (migration `email_start_play_decode_budget`): its traffic cannot spend the
    // Google quota the code exchange's own decodes need, whatever isolates serve it.
    if (!emailStartPlayDecodeAllowed(deps.now())) {
      logEmailStartRefusal(proof.type, 'decode_window');
      return 'retryable';
    }
    if (!(await deps.store(store => store.countEmailStartPlayDecode()))) {
      logEmailStartRefusal(proof.type, 'decode_budget');
      return 'rate_limited';
    }
    // Google's decode is an external HTTP call: never hold the store connection across it.
    deps.releaseStore?.();
    deps.store.release?.();
    const verdict = await verifyProof(proof, null, target, deps);
    if (verdict.kind === 'released') return 'retryable';
    if (verdict.kind !== 'play_integrity') {
      // One refused verdict spends only this request's already-counted decode: it never stops
      // the network for its day, so one bad request on a shared NAT cannot lock out every
      // other user behind that /24 or /48.
      logEmailStartRefusal(proof.type, verdict.kind === 'refused' ? verdict.reason : 'mismatch');
      return 'refused';
    }
    return 'attested';
  }
  if (proof.type === 'app_attest_assertion') {
    // The assertion verifies in this isolate, so the key read, verification and counter advance
    // share one connection; each statement still runs in its own autocommit statement.
    return await deps.store(async store => {
      const storedKey = await store.appAttestKey(proof.keyId);
      if (storedKey === null) return 'attestation_required';
      const verdict = await verifyProof(proof, storedKey, target, deps);
      if (verdict.kind === 'released') return 'retryable';
      if (verdict.kind !== 'app_attest_assertion') {
        logEmailStartRefusal(proof.type, verdict.kind === 'refused' ? verdict.reason : 'mismatch');
        return 'refused';
      }
      const advanced = await store.advanceAppAttestKey({
        keyId: proof.keyId,
        signCount: verdict.signCount,
      });
      if (!advanced) logEmailStartRefusal(proof.type, 'counter_not_increased');
      return advanced ? 'attested' : 'refused';
    });
  }
  const verdict = await verifyProof(proof, null, target, deps);
  if (verdict.kind === 'released') return 'retryable';
  if (verdict.kind !== 'app_attest_key') {
    logEmailStartRefusal(proof.type, verdict.kind === 'refused' ? verdict.reason : 'mismatch');
    return 'refused';
  }
  const registered = await deps.store(store =>
    store.registerAppAttestKey({ keyId: proof.keyId, publicKey: verdict.publicKey })
  );
  return registered === 'registered' ? 'attested' : 'attestation_required';
}
