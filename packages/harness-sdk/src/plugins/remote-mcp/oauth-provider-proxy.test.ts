import { describe, expect, it } from 'vitest';
import { guardAuthProvider } from './credential.js';
import { destinationPolicyFor, makeDeadline } from './http.js';
import { memoryProvider, type MemoryProvider } from './remote-mcp-oauth-fixture.js';

const isRedirect = (value: unknown): value is (url: URL) => Promise<void> =>
  typeof value === 'function';

const wrappedProviderFor = <A extends MemoryProvider>(
  provider: A
): { readonly wrapped: A; readonly stop: () => void } => {
  const deadline = makeDeadline(1_000, { aborted: false });
  return {
    wrapped: guardAuthProvider(
      provider,
      destinationPolicyFor({ fetch: async () => new Response() }, deadline)
    ),
    stop: deadline.stop,
  };
};

const callValue = async (value: unknown): Promise<unknown> => {
  if (typeof value !== 'function') {
    throw new TypeError('expected a function');
  }
  const result: unknown = Reflect.apply(value, undefined, []);
  return await result;
};

const redirectOf = (value: unknown): ((url: URL) => Promise<void>) => {
  if (!isRedirect(value)) {
    throw new Error('expected a redirect function');
  }
  return value;
};

describe('oauth provider accessor descriptors', () => {
  it('invokes an accessor getter on the provider', async () => {
    const seen: unknown[] = [];
    const provider = memoryProvider({ turnsBack: true });
    Object.defineProperty(provider, 'redirectToAuthorization', {
      configurable: true,
      enumerable: true,
      get(this: MemoryProvider) {
        seen.push(this);
        return async (url: URL) => {
          void url;
        };
      },
    });
    const { wrapped, stop } = wrappedProviderFor(provider);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(wrapped, 'redirectToAuthorization');
      const redirect = redirectOf(descriptor?.get?.call(wrapped));
      await redirect(new URL('https://idp.example.test/authorize'));
      expect(seen).toEqual([provider]);
    } finally {
      stop();
    }
  });
});

describe('oauth provider other descriptors', () => {
  it('leaves other property descriptors to the provider', async () => {
    const provider = memoryProvider({ turnsBack: true });
    const { wrapped, stop } = wrappedProviderFor(provider);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(wrapped, 'codeVerifier');
      await expect(callValue(descriptor?.value)).resolves.toBe('');
      expect(Object.getOwnPropertyDescriptor(wrapped, 'missing')).toBeUndefined();
    } finally {
      stop();
    }
  });

  it('reports provider descriptors as configurable on a frozen provider', () => {
    const provider = Object.freeze({ ...memoryProvider({ turnsBack: true }) });
    const { wrapped, stop } = wrappedProviderFor(provider);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(wrapped, 'redirectToAuthorization');
      expect(descriptor?.configurable).toBe(true);
    } finally {
      stop();
    }
  });
});

describe('oauth provider proxy forwarding', () => {
  it('forwards membership and key listing', () => {
    const provider = memoryProvider({ turnsBack: true });
    const { wrapped, stop } = wrappedProviderFor(provider);
    try {
      expect('redirectToAuthorization' in wrapped).toBeTruthy();
      expect(Object.keys(wrapped)).toContain('redirectToAuthorization');
    } finally {
      stop();
    }
  });

  it('forwards property assignment, definition and deletion', () => {
    const provider: MemoryProvider & { marker?: string } = {
      ...memoryProvider({ turnsBack: true }),
      marker: 'one',
    };
    const { wrapped, stop } = wrappedProviderFor(provider);
    try {
      expect(Reflect.set(wrapped, 'marker', 'two')).toBe(true);
      expect(provider.marker).toBe('two');
      Object.defineProperty(wrapped, 'marker', { configurable: true, value: 'three' });
      expect(provider.marker).toBe('three');
      expect(delete wrapped.marker).toBeTruthy();
      expect('marker' in provider).toBeFalsy();
    } finally {
      stop();
    }
  });
});
