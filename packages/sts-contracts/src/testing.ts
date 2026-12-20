// Test-only STS stand-in: an Ed25519 key, its key set, and service tokens shaped as STS signs them
// (services/sts/src/dos/TokenSignerDO.ts). Web Crypto only, so it runs in workerd. Test suites
// import this instead of copying the fixture; it is never imported by shipped code.

import type { BundleResult } from './bundle';
import { STS_ISSUERS } from './token';

export type TestSigner = {
  kid: string;
  privateKey: CryptoKey;
  jwks: { keys: (JsonWebKey & { kid: string })[] };
};

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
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

/** One governed STS route contract: the scope it carries and the workloads allowed to call it. */
export type StsRouteContract = { scope: string; workloads: readonly string[] };

/** A production service token for `contract`'s first allowed workload and its scope. */
export async function stsRouteToken(audience: string, contract: StsRouteContract): Promise<string> {
  return await stsServiceToken({
    workload: contract.workloads[0],
    audience,
    scope: contract.scope,
  });
}

/** A service token for a governed `method path`, or undefined when no route family governs it. */
export async function stsRouteBearer<F extends string>(input: {
  method: string;
  path: string;
  audience: string;
  contracts: Readonly<Record<F, StsRouteContract>>;
  routeFamily: (method: string, path: string) => F | null;
}): Promise<string | undefined> {
  const family = input.routeFamily(input.method, input.path);
  if (family === null) return undefined;
  return await stsRouteToken(input.audience, input.contracts[family]);
}

/** The structural STS binding a deterministic test fixture provides. */
export type TestStsBinding = {
  getBundle: () => Promise<BundleResult>;
  mintTokens: () => Promise<never>;
};

/**
 * A deterministic STS binding for unit tests that exercise a secret read. Values that are
 * `undefined` are reported missing, which the client turns into `SecretUnavailableError`. The
 * ETag must satisfy `BundleEtagSchema` (16-96 base64url characters) or the client treats the
 * answer as a transport error. Minting is not part of the reader's contract, so the tests that
 * only read fail loudly when one mints.
 */
export function stsBinding(
  secrets: Record<string, string | undefined>,
  options: { workload: string; etag?: string; missing?: readonly string[] }
): TestStsBinding {
  const present = Object.entries(secrets).filter(
    (entry): entry is [string, string] => entry[1] !== undefined
  );
  const missing = [
    ...new Set([
      ...Object.entries(secrets)
        .filter(([, value]) => value === undefined)
        .map(([name]) => name),
      ...(options.missing ?? []),
    ]),
  ];
  return {
    getBundle: async (): Promise<BundleResult> => ({
      status: 'ok',
      workload: options.workload,
      environment: 'production',
      etag: options.etag ?? `"${options.workload}-bundle-fixture"`,
      stale: false,
      fetchedAt: '2026-12-02T00:00:00.000Z',
      secrets: Object.fromEntries(present.map(([name, value]) => [name, { value, version: 1 }])),
      missing,
    }),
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
