// Test-only STS stand-in: an Ed25519 key, its key set, and service tokens shaped as STS signs them
// (services/sts/src/dos/TokenSignerDO.ts). Web Crypto only, so it runs in workerd. Test suites
// import this instead of copying the fixture; it is never imported by shipped code.

import { BROKER_CALLER_BUCKET_MS, type BrokerMethod } from './broker-auth';
import type { BundleResult } from './bundle';
import { STS_ISSUERS } from './token';

export type TestSigner = {
  kid: string;
  privateKey: CryptoKey;
  jwks: { keys: (JsonWebKey & { kid: string })[] };
};

export function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function unboundedCanonicalArgument(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${Array.from(value, unboundedCanonicalArgument).join(',')}]`;
  }
  if (typeof value === 'object') {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const members = Object.entries(value)
        .filter(([, member]) => member !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([key, member]) => `${JSON.stringify(key)}:${unboundedCanonicalArgument(member)}`);
      return `{${members.join(',')}}`;
    }
  }
  throw new TypeError('a broker RPC argument is not plain data');
}

/**
 * Mints a v3 broker caller proof for arguments outside the canonical bounds,
 * bypassing canonicalization limits so tests can exercise verifier rejection.
 */
export async function mintUnboundedBrokerCallerProof(
  key: string,
  method: BrokerMethod,
  caller: string,
  args: readonly unknown[],
  options: { environment?: string; now?: number } = {}
): Promise<string> {
  const encoder = new TextEncoder();
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', encoder.encode(unboundedCanonicalArgument(args)))
  );
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-384' },
    false,
    ['sign']
  );
  const bucket = Math.floor((options.now ?? Date.now()) / BROKER_CALLER_BUCKET_MS);
  const environment = options.environment ?? 'production';
  const message = `v3\nSecretsBroker\n${method}\n${environment}\n${caller}\n${bucket}\n${base64url(digest)}`;
  const tag = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message)));
  return `v3.${base64url(tag)}`;
}

function encodeJson(value: unknown): string {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

export async function testSigner(kid = 'sts-test-kid'): Promise<TestSigner> {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('publicKey' in pair) || !('privateKey' in pair)) {
    throw new Error('expected an Ed25519 key pair');
  }
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (exported instanceof ArrayBuffer || typeof exported.x !== 'string') {
    throw new Error('expected an Ed25519 public JWK');
  }
  return {
    kid,
    privateKey: pair.privateKey,
    jwks: { keys: [{ kty: 'OKP', crv: 'Ed25519', x: exported.x, kid, alg: 'EdDSA', use: 'sig' }] },
  };
}

export const STS_ISSUER = STS_ISSUERS.production;
export const STS_JWKS_URL = `${STS_ISSUER}/.well-known/jwks.json`;

let signerPromise: Promise<TestSigner> | undefined;

function signer(): Promise<TestSigner> {
  return (signerPromise ??= testSigner());
}

/** A deployment setting that pins the production STS, as production configures it. */
export const STS_ENV = {
  STS_ENVIRONMENT: 'production',
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
} as const;

/** The test key set for the STS issuer, or undefined when `input` is another URL. */
export async function stsJwks(input: RequestInfo | URL): Promise<Response | undefined> {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== STS_JWKS_URL) return undefined;
  return Response.json((await signer()).jwks);
}

/** A fetch stub that serves the test key set and refuses everything else. */
export async function stsOnlyFetch(input: RequestInfo | URL): Promise<Response> {
  return (await stsJwks(input)) ?? new Response('unexpected', { status: 599 });
}

export async function signToken(
  signer: Pick<TestSigner, 'kid' | 'privateKey'>,
  claims: Record<string, unknown>
): Promise<string> {
  const header = encodeJson({ alg: 'EdDSA', typ: 'at+jwt', kid: signer.kid });
  const input = `${header}.${encodeJson(claims)}`;
  const signature = await crypto.subtle.sign(
    'Ed25519',
    signer.privateKey,
    new TextEncoder().encode(input)
  );
  return `${input}.${base64url(new Uint8Array(signature))}`;
}

let jwksServing = 0;
let fetchBeforeJwks: typeof fetch | undefined;
let jwksFetch: typeof fetch | undefined;

/**
 * Runs `run` while `<issuer>/.well-known/jwks.json` answers `jwks`; every other request reaches
 * the `fetch` in place when serving started, so a test's own fetch stub still sees its calls.
 * Overlapping runs share one stub, restored when the last one ends.
 */
async function servingJwks<R>(
  issuer: string,
  jwks: TestSigner['jwks'],
  run: () => Promise<R>
): Promise<R> {
  if (jwksServing++ === 0) {
    const inner = globalThis.fetch;
    const url = `${issuer.replace(/\/+$/, '')}/.well-known/jwks.json`;
    const serving: typeof fetch = (input, init) =>
      String(input instanceof Request ? input.url : input) === url
        ? Promise.resolve(Response.json(jwks))
        : inner(input, init);
    fetchBeforeJwks = inner;
    jwksFetch = serving;
    globalThis.fetch = serving;
  }
  try {
    return await run();
  } finally {
    if (--jwksServing === 0) {
      if (globalThis.fetch === jwksFetch && fetchBeforeJwks) globalThis.fetch = fetchBeforeJwks;
      fetchBeforeJwks = undefined;
      jwksFetch = undefined;
    }
  }
}

/** Where one RPC method takes its trailing STS token, and the permission that token carries. */
export type RpcTokenRoute = { audience: string; scope: string; authIndex: number };

/**
 * `target` with every RPC method `route` names called the way a real caller does: a fresh STS
 * service token of `workload` in the method's auth argument, verified by the receiver's real
 * admission against `signer`'s key set. A call that already passes a defined auth argument keeps
 * it. Other members are bound to `target`, so private fields keep working.
 */
export function withRpcServiceTokens<T extends object>(
  target: T,
  options: {
    signer: () => Promise<TestSigner>;
    issuer: string;
    workload: string;
    environment?: string;
    route: (method: string) => RpcTokenRoute | undefined;
  }
): T {
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== 'function') return value;
      const route = typeof property === 'string' ? options.route(property) : undefined;
      if (route === undefined) return value.bind(object) as unknown;
      return async (...args: unknown[]): Promise<unknown> => {
        const signer = await options.signer();
        if (args[route.authIndex] === undefined) {
          args[route.authIndex] = await signToken(
            signer,
            serviceClaims({
              issuer: options.issuer,
              workload: options.workload,
              audience: route.audience,
              scope: route.scope,
              environment: options.environment,
            })
          );
        }
        return servingJwks(
          options.issuer,
          signer.jwks,
          async (): Promise<unknown> => Reflect.apply(value, object, args) as unknown
        );
      };
    },
  });
}

/** A valid STS service token for the given workload, audience, and scope. */
export async function stsServiceToken(input: {
  workload: string;
  audience: string;
  scope: string;
}): Promise<string> {
  return await signToken(
    await signer(),
    serviceClaims({
      issuer: STS_ISSUER,
      workload: input.workload,
      audience: input.audience,
      scope: input.scope,
    })
  );
}

/**
 * A valid service token for `route`'s first allowed workload in `audience`, and for the route's
 * scope.
 */
export async function stsRouteToken(input: {
  audience: string;
  route: { workloads: readonly string[]; scope: string };
}): Promise<string> {
  return await stsServiceToken({
    workload: input.route.workloads[0],
    audience: input.audience,
    scope: input.route.scope,
  });
}

/** A deterministic STS binding for tests that exercise a secret read. */
export function stsBinding(input: {
  secrets: Record<string, string | undefined>;
  workload: string;
  etag: string;
  missing?: readonly string[];
}): { getBundle(): Promise<BundleResult>; mintTokens(): Promise<never> } {
  return {
    getBundle: async () => {
      const present = Object.entries(input.secrets).filter(
        (entry): entry is [string, string] => entry[1] !== undefined
      );
      const undefinedNames = Object.entries(input.secrets)
        .filter(([, value]) => value === undefined)
        .map(([name]) => name);
      return {
        status: 'ok',
        workload: input.workload,
        environment: 'production',
        etag: input.etag,
        stale: false,
        fetchedAt: '2026-12-02T00:00:00.000Z',
        secrets: Object.fromEntries(present.map(([name, value]) => [name, { value, version: 1 }])),
        missing: [...undefinedNames, ...(input.missing ?? [])],
      };
    },
    mintTokens: async () => {
      throw new Error('unexpected service token mint');
    },
  };
}

/** STS's claims for a service token of `workload`; `environment` defaults to production. */
export function serviceClaims(input: {
  issuer: string;
  workload: string;
  audience: string;
  scope: string;
  environment?: string;
  issuedAt?: number;
  lifetimeSeconds?: number;
}): Record<string, unknown> {
  const iat = input.issuedAt ?? Math.floor(Date.now() / 1000);
  return {
    iss: input.issuer,
    sub: `service:${input.workload}`,
    client_id: input.workload,
    req: input.workload,
    env: input.environment ?? 'production',
    aud: input.audience,
    scope: input.scope,
    jti: crypto.randomUUID(),
    iat,
    exp: iat + (input.lifetimeSeconds ?? 300),
  };
}
