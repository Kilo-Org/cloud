import {
  GOOGLE_PLAY_INTEGRITY_ENDPOINTS,
  type PlayIntegrityEndpoints,
  ServiceAccountKeySchema,
  type UtsEnvironment,
  parsePlayIntegrityCertificateDigest,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import type { UtsSecrets } from '../secrets';
import { APPLE_APP_ATTEST_ROOT, type AppAttestSettings } from './app-attest';
import {
  type PlayExpectation,
  type PlayIntegrityAuth,
  type PlayIntegrityFederatedBinding,
} from './play-integrity';

/**
 * Attestation configuration from the Worker's vars plus Play Integrity auth (names only here;
 * README "Mobile attestation" gives where each value comes from). `kilo-mobile` is served only
 * where every value is set and valid. Anything less refuses the client: in production whatever is
 * set, and in development as soon as one var is set. The vars are the switch: development with
 * none of them set serves the client without attestation, for the local tests (decision Q67),
 * whatever the secret holds. Production authenticates only through the `PLAY_INTEGRITY_GCP`
 * Cloudflare `federated_credentials` binding and needs no STS bundle; without that binding it is
 * misconfigured and never reads a static key. Development without that binding reads the local
 * stand-in key, and a var set with no usable bundle makes the config `unavailable` (the client is
 * sent to sign in, and its code exchange answers 503 until the bundle comes back).
 *
 * Vars (plain): `ATTEST_APPLE_TEAM_ID`, `ATTEST_APPLE_BUNDLE_ID`,
 * `ATTEST_PLAY_INTEGRITY_PACKAGE_NAME`, `ATTEST_PLAY_INTEGRITY_CERT_DIGESTS` (comma-separated
 * SHA-256 digests of the accepted app signing certificates).
 * Optional synthetic E2E verifier: `ATTEST_E2E_ED25519_PUBLIC_KEY` (SPKI-encoded Ed25519 public
 * key, base64) and `ATTEST_E2E_ALLOWED_ACCOUNT_IDS` (comma-separated UUIDs). Both must be set and
 * valid together, or neither; either var alone enables attestation and is reported as
 * misconfigured until its partner is set.
 * Binding (production, required): `PLAY_INTEGRITY_GCP` Cloudflare GCP Workload Identity Federation
 * binding.
 * Development-only secret: `ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY` (a stand-in service
 * account's JSON key file), from the local bundle `UTS_LOCAL_SECRETS` (src/secrets.ts); no STS
 * policy grants it and production never reads it.
 * Development only: `ATTEST_DEV_ENDPOINTS`, a stand-in App Attest root and Play Integrity origin
 * (refused whenever `PLAY_INTEGRITY_GCP` is bound).
 */

const REQUIRED_VAR_NAMES = [
  'ATTEST_APPLE_TEAM_ID',
  'ATTEST_APPLE_BUNDLE_ID',
  'ATTEST_PLAY_INTEGRITY_CERT_DIGESTS',
  'ATTEST_PLAY_INTEGRITY_PACKAGE_NAME',
] as const;
const DEV_ENDPOINTS_VAR = 'ATTEST_DEV_ENDPOINTS';
const E2E_PUBLIC_KEY_VAR = 'ATTEST_E2E_ED25519_PUBLIC_KEY';
const E2E_ALLOWED_ACCOUNTS_VAR = 'ATTEST_E2E_ALLOWED_ACCOUNT_IDS';
const KEY_SECRET = 'ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY';
const FEDERATED_BINDING = 'PLAY_INTEGRITY_GCP';

export type AttestVarName =
  | (typeof REQUIRED_VAR_NAMES)[number]
  | typeof DEV_ENDPOINTS_VAR
  | typeof E2E_PUBLIC_KEY_VAR
  | typeof E2E_ALLOWED_ACCOUNTS_VAR;
export type AttestEnv = Partial<Record<AttestVarName, string>> & {
  /** Production Cloudflare GCP Workload Identity Federation binding for Play Integrity. */
  PLAY_INTEGRITY_GCP?: PlayIntegrityFederatedBinding;
};
/** A value a misconfigured attestation names: a var, the development secret or the binding. */
export type AttestProblem = AttestVarName | typeof KEY_SECRET | typeof FEDERATED_BINDING;

/** Every attestation var, the development stand-in and E2E verifier included. */
export const ATTEST_VAR_NAMES: readonly AttestVarName[] = [
  ...REQUIRED_VAR_NAMES,
  DEV_ENDPOINTS_VAR,
  E2E_PUBLIC_KEY_VAR,
  E2E_ALLOWED_ACCOUNTS_VAR,
];

export type E2eAttestationSettings = {
  /** SPKI-encoded Ed25519 public key (44-byte DER). */
  publicKeySpki: Uint8Array;
  /** Canonical lowercase UUIDs of synthetic E2E accounts allowed to use `e2e_ed25519`. */
  allowedAccountIds: ReadonlySet<string>;
};

export type AttestationSettings = {
  appAttest: AppAttestSettings;
  play: {
    auth: PlayIntegrityAuth;
    endpoints: PlayIntegrityEndpoints;
    expectation: PlayExpectation;
  };
  /** Optional synthetic mobile E2E Ed25519 attestation; null keeps `e2e_ed25519` refused. */
  e2e: E2eAttestationSettings | null;
};

/**
 * `on`: every value is valid. `off`: no var is set. `misconfigured`: the names of the values that
 * are missing or invalid (never a value). `unavailable`: a var is set and STS gave no usable
 * bundle, so the key is unknown.
 */
export type AttestationConfig =
  | { status: 'on'; settings: AttestationSettings }
  | { status: 'off' }
  | { status: 'misconfigured'; problems: readonly AttestProblem[] }
  | { status: 'unavailable' };

/**
 * What the endpoints do for a client that needs attestation. `verified`: serve it and verify every
 * code exchange. `unattested_development`: development with no attestation config. `refused`: do
 * not serve it; `problems` names the values to fix, empty when no var is set. `unavailable`: serve
 * it, and answer its code exchange with a retryable 503 until the key can be read.
 */
export type AttestationPolicy =
  | { kind: 'verified'; settings: AttestationSettings }
  | { kind: 'unattested_development' }
  | { kind: 'refused'; problems: readonly AttestProblem[] }
  | { kind: 'unavailable' };

const TeamIdSchema = z.string().regex(/^[A-Z0-9]{10}$/);
/** A reverse-domain app id: an iOS bundle id or an Android package name. */
const AppIdSchema = z
  .string()
  .max(155)
  .regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_-]*)+$/);
const DigestsSchema = z
  .string()
  .transform(value => value.split(','))
  .pipe(z.array(z.string()).min(1).max(8))
  .transform((values, context) => {
    const digests: Uint8Array[] = [];
    for (const value of values) {
      const digest = parsePlayIntegrityCertificateDigest(value);
      if (digest === null) {
        context.addIssue({ code: 'custom', message: 'a SHA-256 digest' });
        return z.NEVER;
      }
      digests.push(digest);
    }
    return digests;
  });
const ServiceAccountKeyJsonSchema = z
  .string()
  .transform((value, context) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      context.addIssue({ code: 'custom', message: 'JSON' });
      return z.NEVER;
    }
  })
  .pipe(ServiceAccountKeySchema);

/** A loopback origin, the only place a development stand-in may live. */
const LoopbackOriginSchema = z.url().refine(value => {
  const url = new URL(value);
  return (
    url.origin === value &&
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
  );
}, 'a loopback origin');

const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);
const ED25519_SPKI_BYTES = 44;

const E2eEd25519PublicKeySchema = z
  .base64()
  .transform(value => new Uint8Array(Buffer.from(value, 'base64')))
  .refine(
    bytes =>
      bytes.length === ED25519_SPKI_BYTES &&
      ED25519_SPKI_PREFIX.every((byte, idx) => bytes[idx] === byte),
    'an SPKI-encoded Ed25519 public key'
  );

const E2eAllowedAccountsSchema = z
  .string()
  .transform(value =>
    value
      .split(',')
      .map(item => item.trim().toLowerCase())
      .filter(item => item.length > 0)
  )
  .pipe(z.array(z.uuid()).min(1).max(16))
  .transform(values => new Set(values));

const DevEndpointsSchema = z.strictObject({
  /** A stand-in App Attest root certificate, DER in standard base64. */
  appleRootCertificate: z.base64().transform(value => new Uint8Array(Buffer.from(value, 'base64'))),
  /** The origin of a stand-in for Google's token endpoint (`/token`) and Play Integrity (`/v1`). */
  playIntegrityOrigin: LoopbackOriginSchema,
});

type DevEndpoints = { appleRoot: Uint8Array; play: PlayIntegrityEndpoints };

function devEndpoints(raw: string): DevEndpoints | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = DevEndpointsSchema.safeParse(json);
  if (!parsed.success) return null;
  const origin = parsed.data.playIntegrityOrigin;
  return {
    appleRoot: parsed.data.appleRootCertificate,
    play: { tokenUri: `${origin}/token`, apiBase: `${origin}/v1` },
  };
}

export function readAttestationConfig(
  env: AttestEnv,
  secrets: UtsSecrets,
  environment: UtsEnvironment
): AttestationConfig {
  const present = (name: AttestVarName) => (env[name] ?? '').trim() !== '';
  const varSet =
    REQUIRED_VAR_NAMES.some(present) ||
    present(DEV_ENDPOINTS_VAR) ||
    present(E2E_PUBLIC_KEY_VAR) ||
    present(E2E_ALLOWED_ACCOUNTS_VAR);
  const federatedBinding =
    typeof env.PLAY_INTEGRITY_GCP?.fetch === 'function' ? env.PLAY_INTEGRITY_GCP : null;
  // The vars are the switch: with none of them set attestation is off, whatever the secret holds,
  // so a bundle that delivers the key cannot make an environment without attestation refuse.
  if (!varSet) return { status: 'off' };
  // Only development without the binding reads the stand-in key; production never does.
  const readsKey = federatedBinding === null && environment === 'development';
  if (readsKey && secrets.status !== 'read') return { status: 'unavailable' };

  const problems: AttestProblem[] = [];
  const check = <Output>(name: AttestVarName, schema: z.ZodType<Output, string>) => {
    const parsed = schema.safeParse((env[name] ?? '').trim());
    if (!parsed.success) problems.push(name);
    return parsed.data;
  };
  const teamId = check('ATTEST_APPLE_TEAM_ID', TeamIdSchema);
  const bundleId = check('ATTEST_APPLE_BUNDLE_ID', AppIdSchema);
  let playAuth: PlayIntegrityAuth | undefined;
  if (federatedBinding !== null) {
    playAuth = { kind: 'federated', binding: federatedBinding };
  } else if (!readsKey || secrets.status !== 'read') {
    problems.push(FEDERATED_BINDING);
  } else {
    const parsedKey = ServiceAccountKeyJsonSchema.safeParse(
      (secrets.values[KEY_SECRET] ?? '').trim()
    );
    if (!parsedKey.success) problems.push(KEY_SECRET);
    else playAuth = { kind: 'service_account_key', key: parsedKey.data };
  }
  const digests = check('ATTEST_PLAY_INTEGRITY_CERT_DIGESTS', DigestsSchema);
  const packageName = check('ATTEST_PLAY_INTEGRITY_PACKAGE_NAME', AppIdSchema);

  // Stand-ins only in development without a federated GCP binding: anywhere else the var alone
  // refuses the client so federated GCP tokens are never sent to a stand-in origin.
  let endpoints: DevEndpoints | null = null;
  const devRaw = env[DEV_ENDPOINTS_VAR];
  if (devRaw !== undefined && devRaw.trim() !== '') {
    endpoints =
      environment === 'development' && federatedBinding === null ? devEndpoints(devRaw) : null;
    if (endpoints === null) problems.push(DEV_ENDPOINTS_VAR);
  }

  // Optional synthetic E2E Ed25519 verifier: both vars must be set and valid together, or neither.
  let e2e: E2eAttestationSettings | null = null;
  const hasE2eKey = present(E2E_PUBLIC_KEY_VAR);
  const hasE2eAccounts = present(E2E_ALLOWED_ACCOUNTS_VAR);
  if (hasE2eKey || hasE2eAccounts) {
    const e2eKey = check(E2E_PUBLIC_KEY_VAR, E2eEd25519PublicKeySchema);
    const e2eAccounts = check(E2E_ALLOWED_ACCOUNTS_VAR, E2eAllowedAccountsSchema);
    if (e2eKey !== undefined && e2eAccounts !== undefined) {
      e2e = { publicKeySpki: e2eKey, allowedAccountIds: e2eAccounts };
    }
  }

  if (
    problems.length > 0 ||
    teamId === undefined ||
    bundleId === undefined ||
    playAuth === undefined ||
    digests === undefined ||
    packageName === undefined
  ) {
    return { status: 'misconfigured', problems };
  }
  return {
    status: 'on',
    settings: {
      appAttest: {
        appId: `${teamId}.${bundleId}`,
        rootCertificate: endpoints?.appleRoot ?? APPLE_APP_ATTEST_ROOT,
        environments:
          environment === 'development' ? ['production', 'development'] : ['production'],
      },
      play: {
        auth: playAuth,
        endpoints: endpoints?.play ?? GOOGLE_PLAY_INTEGRITY_ENDPOINTS,
        expectation: { packageName, certificateDigests: digests },
      },
      e2e,
    },
  };
}

export function attestationPolicy(
  config: AttestationConfig,
  environment: UtsEnvironment
): AttestationPolicy {
  if (config.status === 'on') return { kind: 'verified', settings: config.settings };
  if (config.status === 'unavailable') return { kind: 'unavailable' };
  if (config.status === 'off' && environment === 'development') {
    return { kind: 'unattested_development' };
  }
  return { kind: 'refused', problems: config.status === 'off' ? [] : config.problems };
}
