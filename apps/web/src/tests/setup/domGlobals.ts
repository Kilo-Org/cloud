/**
 * Jest runs in the node environment where tests install per-test linkedom
 * windows; linkedom does not implement form association, so
 * `window.HTMLFormElement` and the `HTMLFormElement` global never exist.
 * @radix-ui/react-switch and @radix-ui/react-select evaluate
 * `associatedForm instanceof HTMLFormElement` inside an effect, which throws
 * `ReferenceError: HTMLFormElement is not defined` in that environment.
 *
 * Define a constructor that matches no element: no element ever fails
 * `instanceof` here, so with no real form association Radix's form-reset
 * path stays off, exactly as it did under the pre-1.4/2.3 packages, and the
 * later linkedom global patch-up in the test cannot re-enable it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

if (typeof globalThis.HTMLFormElement === 'undefined') {
  Object.defineProperty(globalThis, 'HTMLFormElement', {
    value: class HTMLFormElement {
      constructor() {
        // Intentionally matches no linkedom element for `instanceof`.
      }
    },
    configurable: true,
    writable: false,
  });
}

/**
 * The new Radix packages (@radix-ui/react-select@2.4.1 among them) read
 * `getComputedStyle(...)` inside effects during render, which the node
 * environment has never provided; linkedom implements no CSSOM at all, so
 * its window has no `getComputedStyle` either. Stub it with an empty style
 * object: layout numbers parse to NaN exactly where the old packages never
 * computed them, and no test asserts measured geometry.
 */
if (typeof globalThis.getComputedStyle === 'undefined') {
  Object.defineProperty(globalThis, 'getComputedStyle', {
    value: (): CSSStyleDeclaration =>
      ({ animationName: 'none', display: 'block' }) as unknown as CSSStyleDeclaration,
    configurable: true,
    // Per-test linkedom shims (EnvironmentAccess.test.ts) reassign this
    // global between tests, so it must stay writable.
    writable: true,
  });
}

/**
 * Next's server runtime reads `globalThis.AsyncLocalStorage` when it builds
 * the request async stores and caches the store on `globalThis` under a
 * versioned symbol. A store module that loads before this global is set
 * caches a fake store whose `run` throws, and a later assignment cannot
 * repair the cached fake. The node runtime has the real class, so install
 * it here, before any test module's import chain reaches `next/server`.
 */
if (typeof globalThis.AsyncLocalStorage === 'undefined') {
  globalThis.AsyncLocalStorage = AsyncLocalStorage;
}

/**
 * CI tests must not open real connections to public hosts: an unmocked fetch
 * hangs until the test timeout instead of naming the offending URL. Loopback
 * and reserved test domains stay reachable so local servers and fake KMS/usage
 * stubs keep working. Tests that install their own `globalThis.fetch` mock
 * after setup naturally bypass this guard.
 */
const LOOPBACK_HOSTNAMES: Record<string, true> = {
  localhost: true,
  '127.0.0.1': true,
  '::1': true,
};
const RESERVED_TEST_SUFFIXES = ['.invalid', '.test', '.example.test'];

export function isAllowedFetchHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  const host =
    normalized.startsWith('[') && normalized.endsWith(']') ? normalized.slice(1, -1) : normalized;
  if (LOOPBACK_HOSTNAMES[host] === true) return true;
  return RESERVED_TEST_SUFFIXES.some(suffix => host.endsWith(suffix));
}

type FetchInputTarget =
  | { kind: 'relative'; path: string }
  | { kind: 'url'; raw: string }
  | { kind: 'unrecognized' };

function fetchInputTarget(input: unknown): FetchInputTarget {
  if (typeof input === 'string') {
    if (input.startsWith('/') && !input.startsWith('//')) {
      return { kind: 'relative', path: input };
    }
    return { kind: 'url', raw: input };
  }
  if (input instanceof URL) return { kind: 'url', raw: input.href };
  if (typeof input === 'object' && input !== null && 'url' in input) {
    const url = input.url;
    if (typeof url === 'string') return { kind: 'url', raw: url };
  }
  return { kind: 'unrecognized' };
}

function blockedFetchError(url?: string): Error {
  const detail = url ? ` to ${url}` : ' (unrecognized input)';
  return new Error(
    `Blocked external fetch${detail} during CI tests. Mock fetch or set KILO_ALLOW_EXTERNAL_EGRESS=1 to allow public network access.`
  );
}

type FetchGuardTarget = { fetch?: typeof fetch };

export function installLoopbackFetchGuard(
  target: FetchGuardTarget = globalThis,
  env: Readonly<Record<string, string | undefined>> = process.env
): void {
  if (env.CI !== 'true' || env.KILO_ALLOW_EXTERNAL_EGRESS === '1') return;
  const nativeFetch = target.fetch;
  if (typeof nativeFetch !== 'function') return;
  const marked = nativeFetch as typeof fetch & { __kilocodeLoopbackGuard?: boolean };
  if (marked.__kilocodeLoopbackGuard === true) return;

  const guarded = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const targetInput = fetchInputTarget(input);
    if (targetInput.kind === 'unrecognized') {
      throw blockedFetchError();
    }
    if (targetInput.kind === 'url') {
      let parsed: URL;
      try {
        // Scheme-relative inputs are remote URLs, not relative paths.
        parsed = targetInput.raw.startsWith('//')
          ? new URL(`https:${targetInput.raw}`)
          : new URL(targetInput.raw);
      } catch {
        throw blockedFetchError();
      }
      if (!isAllowedFetchHostname(parsed.hostname)) {
        // Log origin only: userinfo, path segments, query strings, and fragments can carry tokens.
        throw blockedFetchError(parsed.origin);
      }
    }
    const requestedRedirect =
      init?.redirect ??
      (typeof Request !== 'undefined' && input instanceof Request ? input.redirect : undefined);
    const shouldFollowLoopback = requestedRedirect === undefined || requestedRedirect === 'follow';
    const baseUrl =
      targetInput.kind === 'url'
        ? targetInput.raw.startsWith('//')
          ? `https:${targetInput.raw}`
          : targetInput.raw
        : undefined;

    const initialRedirectInit: RequestInit =
      typeof Request !== 'undefined' && input instanceof Request
        ? { method: input.method, headers: input.headers, signal: input.signal, ...init }
        : { ...init };

    const checkResponse = async (
      response: Response,
      currentUrl: string | undefined,
      currentInit: RequestInit,
      hopsRemaining: number
    ): Promise<Response> => {
      if (response && typeof response.url === 'string' && response.url.length > 0) {
        let finalUrl: URL | undefined;
        try {
          finalUrl = new URL(response.url);
        } catch {
          // Ignore non-absolute synthetic mock response URLs.
        }
        if (finalUrl && !isAllowedFetchHostname(finalUrl.hostname)) {
          throw blockedFetchError(finalUrl.origin);
        }
      }
      const isRedirect =
        response &&
        typeof response.status === 'number' &&
        (response.status === 301 ||
          response.status === 302 ||
          response.status === 303 ||
          response.status === 307 ||
          response.status === 308);
      const location = isRedirect ? response.headers?.get?.('location') : null;
      if (!shouldFollowLoopback || !location) {
        return response;
      }
      void response.body?.cancel?.();
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl || response.url || undefined);
      } catch {
        throw blockedFetchError();
      }
      if (!isAllowedFetchHostname(nextUrl.hostname)) {
        throw blockedFetchError(nextUrl.origin);
      }
      if (hopsRemaining <= 0) {
        throw new TypeError('Too many redirects');
      }
      const currentMethod = (currentInit.method ?? 'GET').toUpperCase();
      const shouldSwitchToGet =
        (response.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') ||
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST');
      const nextMethod = shouldSwitchToGet ? 'GET' : currentInit.method;
      const nextInit: RequestInit = {
        ...currentInit,
        method: nextMethod,
        body: shouldSwitchToGet ? undefined : currentInit.body,
        redirect: 'manual',
      };
      const nextResponse = await nativeFetch.call(target, nextUrl.toString(), nextInit);
      return checkResponse(nextResponse, nextUrl.toString(), nextInit, hopsRemaining - 1);
    };

    const callInit =
      shouldFollowLoopback && init !== undefined
        ? { ...init, redirect: 'manual' as const }
        : shouldFollowLoopback
          ? { redirect: 'manual' as const }
          : init;
    return Promise.resolve(nativeFetch.call(target, input, callInit)).then(response =>
      checkResponse(response, baseUrl, initialRedirectInit, 20)
    );
  } as typeof fetch & { __kilocodeLoopbackGuard?: boolean };
  Object.defineProperty(guarded, '__kilocodeLoopbackGuard', {
    value: true,
    configurable: false,
    enumerable: false,
    writable: false,
  });
  target.fetch = guarded;
}

installLoopbackFetchGuard();
