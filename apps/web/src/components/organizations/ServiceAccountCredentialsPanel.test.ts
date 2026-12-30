import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
  UTS_MULTI_TENANT_OIDC_PINNING,
  UTS_OIDC_DEFAULT_TTL_SECONDS,
  UTS_OIDC_MAX_TTL_SECONDS,
  UTS_OIDC_MIN_TTL_SECONDS,
} from '@kilocode/uts-contracts';
import { ServiceAccountCredentialsPanel } from './ServiceAccountCredentialsPanel';

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    linkedom = requireFromHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'Node',
    'Element',
    'Text',
    'Event',
  ]) {
    previous.set(name, globals[name]);
    globals[name] = name === 'window' ? window : name === 'document' ? document : window[name];
  }
  const container = (document as any).getElementById('root') as HTMLElement;
  return {
    container,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

let mounted: { container: HTMLElement; root: Root; cleanup: () => void } | undefined;
const mockFetch = jest.fn<(...args: unknown[]) => Promise<unknown>>();

function reactProps(element: Element): Record<string, any> {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  return (element as any)[key];
}

async function flush() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

function mount() {
  const dom = installDom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(
      createElement(ServiceAccountCredentialsPanel, {
        organizationId: 'org_123',
        botUserId: 'bot_123',
        sessionRef: 'session_123',
      })
    );
  });
  mounted = { ...dom, root };
}

function button(text: string): HTMLButtonElement | undefined {
  return Array.from(mounted!.container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === text
  );
}

function input(idPrefix: string): HTMLInputElement {
  const element = mounted!.container.querySelector(`input[id^="${idPrefix}"]`);
  if (!element) throw new Error(`missing input ${idPrefix}`);
  return element as HTMLInputElement;
}

function setInputValue(element: HTMLInputElement, value: string) {
  act(() => {
    reactProps(element).onChange({ target: { value } });
  });
}

function submitForm() {
  const form = mounted!.container.querySelector('form')!;
  act(() => {
    reactProps(form).onSubmit({ preventDefault: () => {} });
  });
}

function requests(method: string): { url: string; body?: Record<string, unknown> }[] {
  return mockFetch.mock.calls
    .filter(([, init]) => ((init as { method?: string } | undefined)?.method ?? 'GET') === method)
    .map(([url, init]) => ({
      url: String(url),
      body: (init as { body?: string } | undefined)?.body
        ? JSON.parse((init as { body: string }).body)
        : undefined,
    }));
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFetch.mockImplementation(async (_url, init) => {
    const method = (init as { method?: string } | undefined)?.method ?? 'GET';
    if (method === 'GET') {
      const url = String(_url);
      return {
        ok: true,
        status: 200,
        json: async () => (url.includes('/oidc-policies') ? { policies: [] } : { keys: [] }),
      };
    }
    if (String(_url).includes('/oidc-policies')) {
      return { ok: true, status: 201, json: async () => ({ policy: { id: 'policy_1' } }) };
    }
    return { ok: true, status: 201, json: async () => ({ token: 'kilo_bot_secret' }) };
  });
  (globalThis as { fetch: unknown }).fetch = mockFetch;
});

afterEach(async () => {
  if (mounted) {
    await act(async () => {
      mounted!.root.unmount();
    });
    mounted.cleanup();
    mounted = undefined;
  }
});

describe('ServiceAccountCredentialsPanel', () => {
  it('uses canonical credential lifetime defaults and scope when minting a key', async () => {
    mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();

    const daysInput = input('sa-key-days-');
    expect(daysInput.value).toBe(String(UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS));
    expect(daysInput.getAttribute('min')).toBe('1');
    expect(daysInput.getAttribute('max')).toBe(String(UTS_CREDENTIAL_MAX_LIFETIME_DAYS));

    setInputValue(input('sa-key-name-'), 'prod-worker');
    submitForm();
    await flush();

    const posted = requests('POST').filter(request => request.url.includes('/bot-keys'));
    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toMatchObject({
      name: 'prod-worker',
      expires_in_days: UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
    });
  });

  it('requests bot keys and OIDC policies filtered by the panel bot user', async () => {
    mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    act(() => button('OIDC Trust Policies')?.click());
    await flush();

    const urls = requests('GET').map(request => request.url);
    expect(urls).toContain('/api/organizations/org_123/bot-keys?bot_user_id=bot_123');
    expect(urls).toContain('/api/organizations/org_123/oidc-policies?bot_user_id=bot_123');
  });

  it('filters unfiltered legacy responses to the panel bot user', async () => {
    mockFetch.mockImplementation(async _url => ({
      ok: true,
      status: 200,
      json: async () => ({
        keys: [
          {
            id: 'key-own',
            name: 'own-key',
            last_four: 'aaaa',
            expires_at: '2027-01-01T00:00:00Z',
            last_used_at: null,
            bot_user_id: 'bot_123',
          },
          {
            id: 'key-other',
            name: 'other-key',
            last_four: 'bbbb',
            expires_at: '2027-01-01T00:00:00Z',
            last_used_at: null,
            bot_user_id: 'bot_other',
          },
        ],
        policies: [
          {
            id: 'policy-own',
            name: 'own-policy',
            bot_user_id: 'bot_123',
            issuer: 'https://idp.example.test',
            audience: null,
            subject_pattern: 'repo:acme/app:*',
            max_ttl_seconds: UTS_OIDC_DEFAULT_TTL_SECONDS,
            created_at: '2026-01-01T00:00:00Z',
            last_used_at: null,
          },
          {
            id: 'policy-other',
            name: 'other-policy',
            bot_user_id: 'bot_other',
            issuer: 'https://idp.example.test',
            audience: null,
            subject_pattern: 'repo:acme/app:*',
            max_ttl_seconds: UTS_OIDC_DEFAULT_TTL_SECONDS,
            created_at: '2026-01-01T00:00:00Z',
            last_used_at: null,
          },
        ],
      }),
    }));

    mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(mounted!.container.textContent).toContain('own-key');
    expect(mounted!.container.textContent).not.toContain('other-key');

    act(() => button('OIDC Trust Policies')?.click());
    await flush();
    expect(mounted!.container.textContent).toContain('own-policy');
    expect(mounted!.container.textContent).not.toContain('other-policy');
  });

  it('uses canonical OIDC TTL bounds and accepts policies up to the shared maximum', async () => {
    mount();
    act(() => button('OIDC Trust Policies')?.click());
    await flush();

    const ttlInput = input('sa-oidc-ttl-');
    expect(ttlInput.value).toBe(String(UTS_OIDC_DEFAULT_TTL_SECONDS));
    expect(ttlInput.getAttribute('min')).toBe(String(UTS_OIDC_MIN_TTL_SECONDS));
    expect(ttlInput.getAttribute('max')).toBe(String(UTS_OIDC_MAX_TTL_SECONDS));
    expect(mounted!.container.textContent).toContain(
      `Max Token TTL (${UTS_OIDC_MIN_TTL_SECONDS}–${UTS_OIDC_MAX_TTL_SECONDS}s)`
    );

    setInputValue(input('sa-oidc-name-'), 'prod-deploy-ci');
    setInputValue(input('sa-oidc-sub-'), 'repo:acme/app:ref:refs/heads/main');
    setInputValue(ttlInput, String(UTS_OIDC_MAX_TTL_SECONDS));
    submitForm();
    await flush();

    const posted = requests('POST').filter(request => request.url.includes('/oidc-policies'));
    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toMatchObject({ max_ttl_seconds: UTS_OIDC_MAX_TTL_SECONDS });
    expect(mounted!.container.textContent).not.toContain('Max TTL must be between');
  });

  it('rejects OIDC TTL values above the shared maximum with shared bounds text', async () => {
    mount();
    act(() => button('OIDC Trust Policies')?.click());
    await flush();

    setInputValue(input('sa-oidc-name-'), 'prod-deploy-ci');
    setInputValue(input('sa-oidc-sub-'), 'repo:acme/app:ref:refs/heads/main');
    setInputValue(input('sa-oidc-ttl-'), String(UTS_OIDC_MAX_TTL_SECONDS + 1));
    submitForm();
    await flush();

    expect(requests('POST').filter(request => request.url.includes('/oidc-policies'))).toHaveLength(
      0
    );
    expect(mounted!.container.textContent).toContain(
      `Max TTL must be between ${UTS_OIDC_MIN_TTL_SECONDS} and ${UTS_OIDC_MAX_TTL_SECONDS} seconds.`
    );
  });

  it('initializes OIDC form state from the GitHub preset and matches re-selecting it', async () => {
    mount();
    act(() => button('OIDC Trust Policies')?.click());
    await flush();

    const presetSelect = (): HTMLSelectElement =>
      mounted!.container.querySelector('select[id^="sa-oidc-preset-"]') as HTMLSelectElement;
    const claimKeys = (): string[] =>
      Array.from(mounted!.container.querySelectorAll('input[aria-label="Extra claim key"]')).map(
        element => (element as HTMLInputElement).value
      );
    const selectPreset = (value: string) => {
      act(() => {
        reactProps(presetSelect()).onChange({ target: { value } });
      });
    };

    expect(presetSelect().value).toBe('github');
    const initialIssuer = input('sa-oidc-issuer-').value;
    expect(initialIssuer).not.toBe('');
    expect(claimKeys()).toEqual(['repository_id', 'repository_owner_id']);

    selectPreset('custom');
    expect(input('sa-oidc-issuer-').value).toBe('');
    expect(input('sa-oidc-issuer-').getAttribute('placeholder')).toMatch(/^https:\/\//);
    expect(input('sa-oidc-sub-').getAttribute('placeholder')).toBe('my-service:*');
    expect(claimKeys()).toEqual([]);

    selectPreset('github');
    expect(input('sa-oidc-issuer-').value).toBe(initialIssuer);
    expect(claimKeys()).toEqual(['repository_id', 'repository_owner_id']);
  });

  it('derives multi-tenant preset issuers and required starter claims from the shared contract', async () => {
    mount();
    act(() => button('OIDC Trust Policies')?.click());
    await flush();

    const presetSelect = mounted!.container.querySelector(
      'select[id^="sa-oidc-preset-"]'
    ) as HTMLSelectElement;
    const claimKeys = (): string[] =>
      Array.from(mounted!.container.querySelectorAll('input[aria-label="Extra claim key"]')).map(
        element => (element as HTMLInputElement).value
      );
    const cases: [string, string, string[]][] = [
      [
        'github',
        UTS_MULTI_TENANT_OIDC_PINNING.github.issuer,
        ['repository_id', 'repository_owner_id'],
      ],
      ['gitlab', UTS_MULTI_TENANT_OIDC_PINNING.gitlab.issuer, ['project_id', 'namespace_id']],
      ['gcp', UTS_MULTI_TENANT_OIDC_PINNING.google.issuer, ['email']],
      ['terraform', UTS_MULTI_TENANT_OIDC_PINNING.terraform.issuer, ['terraform_organization_id']],
    ];
    for (const [presetId, expectedIssuer, expectedClaims] of cases) {
      act(() => {
        reactProps(presetSelect).onChange({ target: { value: presetId } });
      });
      expect(input('sa-oidc-issuer-').value).toBe(expectedIssuer);
      expect(input('sa-oidc-issuer-').getAttribute('placeholder')).toBe(expectedIssuer);
      expect(claimKeys()).toEqual(expectedClaims);
    }
  });

  it('surfaces clipboard write rejections instead of reporting the token as copied', async () => {
    mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();

    setInputValue(input('sa-key-name-'), 'prod-worker');
    submitForm();
    await flush();

    const writeText = jest
      .fn<(value: string) => Promise<void>>()
      .mockRejectedValue(new Error('clipboard denied'));
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const tokenCode = Array.from(mounted!.container.querySelectorAll('code')).find(element =>
      element.textContent?.includes('kilo_bot_secret')
    );
    expect(tokenCode).toBeDefined();
    const copyButton = tokenCode?.parentElement?.querySelector<HTMLButtonElement>('button');
    expect(copyButton).not.toBeNull();

    act(() => copyButton?.click());
    await flush();

    expect(writeText).toHaveBeenCalledWith('kilo_bot_secret');
    expect(mounted!.container.textContent).toContain('Failed to copy API key to clipboard.');
    expect(mounted!.container.querySelector('.lucide-check')).toBeNull();
  });

  it('builds the reauth link from the shared sign-in path for 401/403 refusals', async () => {
    mockFetch.mockImplementationOnce(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: 'org_sso_required' }),
    }));

    mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();

    const link = mounted!.container.querySelector('a');
    expect(link?.getAttribute('href')).toBe(
      '/api/auth/uts/start?callbackPath=%2Forganizations%2Forg_123%2Fservice-accounts' +
        '&sso=true&reauth=session_123'
    );
    expect(link?.textContent).toBe('Sign in with SSO');
    expect(mounted!.container.textContent).toContain('org_sso_required');
  });

  it('uses the shared 401/403 gate before entering reauth mode for error responses', async () => {
    mockFetch.mockImplementationOnce(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: 'org_sso_required' }),
    }));

    mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();

    expect(mounted!.container.querySelector('a')).toBeNull();
    expect(mounted!.container.textContent).toContain('org_sso_required');
  });

  it('only shows the step-up message for 403 insufficient authentication refusals', async () => {
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      if (method === 'GET') return { ok: true, status: 200, json: async () => ({ keys: [] }) };
      return {
        ok: false,
        status: 400,
        json: async () => ({ error: 'insufficient_user_authentication' }),
      };
    });

    mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    setInputValue(input('sa-key-name-'), 'prod-worker');
    submitForm();
    await flush();

    expect(mounted!.container.textContent).toContain('insufficient_user_authentication');
    expect(mounted!.container.textContent).not.toContain(
      'Fresh sign-in or passkey step-up required'
    );
    expect(mounted!.container.querySelector('a')).toBeNull();

    mockFetch.mockImplementationOnce(async () => ({
      ok: false,
      status: 403,
      json: async () => ({ error: 'insufficient_user_authentication' }),
    }));
    submitForm();
    await flush();

    expect(mounted!.container.textContent).toContain('Fresh sign-in or passkey step-up required');
    expect(mounted!.container.querySelector('a')?.getAttribute('href')).toContain(
      'reauth=session_123'
    );
  });

  it('clones preset starter claims so editing, submitting, and resetting never mutate defaults', async () => {
    mount();
    act(() => button('OIDC Trust Policies')?.click());
    await flush();

    const claimKeys = (): string[] =>
      Array.from(mounted!.container.querySelectorAll('input[aria-label="Extra claim key"]')).map(
        element => (element as HTMLInputElement).value
      );
    const claimValues = (): string[] =>
      Array.from(mounted!.container.querySelectorAll('input[aria-label="Extra claim value"]')).map(
        element => (element as HTMLInputElement).value
      );

    expect(claimKeys()).toEqual(['repository_id', 'repository_owner_id']);

    const firstKey = mounted!.container.querySelector(
      'input[aria-label="Extra claim key"]'
    ) as HTMLInputElement;
    const firstValue = mounted!.container.querySelector(
      'input[aria-label="Extra claim value"]'
    ) as HTMLInputElement;
    setInputValue(firstKey, 'custom_claim');
    setInputValue(firstValue, 'abc');

    setInputValue(input('sa-oidc-name-'), 'prod-deploy-ci');
    setInputValue(input('sa-oidc-sub-'), 'repo:acme/app:ref:refs/heads/main');
    submitForm();
    await flush();

    const posted = requests('POST').filter(request => request.url.includes('/oidc-policies'));
    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toMatchObject({
      extra_claims: { custom_claim: 'abc' },
    });

    expect(claimKeys()).toEqual(['repository_id', 'repository_owner_id']);
    expect(claimValues()).toEqual(['', '']);

    const presetSelect = mounted!.container.querySelector(
      'select[id^="sa-oidc-preset-"]'
    ) as HTMLSelectElement;
    act(() => {
      reactProps(presetSelect).onChange({ target: { value: 'custom' } });
    });
    act(() => {
      reactProps(presetSelect).onChange({ target: { value: 'github' } });
    });
    expect(claimKeys()).toEqual(['repository_id', 'repository_owner_id']);
  });
});
