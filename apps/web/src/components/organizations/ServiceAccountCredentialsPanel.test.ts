import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CREDENTIAL_SESSION_HEADER } from '@kilocode/web-shared/lib/uts-bff/credential-wire';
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

interface PanelProps {
  organizationId: string;
  botUserId: string;
  sessionRef: string | null;
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_PANEL_PROPS: PanelProps = {
  organizationId: 'org_123',
  botUserId: 'bot_123',
  sessionRef: 'session_123',
};

let mounted:
  | { container: HTMLElement; root: Root; client: QueryClient; cleanup: () => void }
  | undefined;
const mockFetch = jest.fn<(...args: unknown[]) => Promise<unknown>>();

function reactProps(element: Element): Record<string, any> {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  return (element as any)[key];
}

async function flush() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

function mount(props: Partial<PanelProps> = {}) {
  return mountPanels([{ ...BASE_PANEL_PROPS, ...props }]);
}

function mountPanels(panels: PanelProps[]) {
  const dom = installDom();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        ...panels.map((panel, index) =>
          createElement(
            'div',
            { key: index, 'data-panel': String(index) },
            createElement(ServiceAccountCredentialsPanel, panel)
          )
        )
      )
    );
  });
  mounted = {
    ...dom,
    root,
    client,
    cleanup: () => {
      client.clear();
      dom.cleanup();
    },
  };
  return mounted;
}

function panel(index: number): Element {
  const element = mounted!.container.querySelector(`[data-panel="${index}"]`);
  if (!element) throw new Error(`missing panel ${index}`);
  return element;
}

function button(text: string, scope: Element = mounted!.container): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === text
  );
}

function input(idPrefix: string, scope: Element = mounted!.container): HTMLInputElement {
  const element = scope.querySelector(`input[id^="${idPrefix}"]`);
  if (!element) throw new Error(`missing input ${idPrefix}`);
  return element as HTMLInputElement;
}

function setInputValue(element: HTMLInputElement, value: string) {
  act(() => {
    reactProps(element).onChange({ target: { value } });
  });
}

function submitForm(scope: Element = mounted!.container) {
  const form = scope.querySelector('form')!;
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
    return { ok: true, status: 201, json: async () => ({ token: 'sample-minted-value' }) };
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

  it('requests organization-wide bot keys and OIDC policies for shared sibling panels', async () => {
    mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    act(() => button('OIDC Trust Policies')?.click());
    await flush();

    const urls = requests('GET').map(request => request.url);
    expect(urls).toContain('/api/organizations/org_123/bot-keys');
    expect(urls).toContain('/api/organizations/org_123/oidc-policies');
    expect(urls.every(url => !url.includes('bot_user_id='))).toBe(true);
  });

  it('slices org-wide responses to the panel bot user', async () => {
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
      element.textContent?.includes('sample-minted-value')
    );
    expect(tokenCode).toBeDefined();
    const copyButton = tokenCode?.parentElement?.querySelector<HTMLButtonElement>('button');
    expect(copyButton).not.toBeNull();

    act(() => copyButton?.click());
    await flush();

    expect(writeText).toHaveBeenCalledWith('sample-minted-value');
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

  it('shares one org fetch across sibling panels and slices rows by bot user id', async () => {
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      if (method !== 'GET') return { ok: true, status: 201, json: async () => ({}) };
      if (String(url).includes('/oidc-policies')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            policies: [
              {
                id: 'p_a',
                name: 'Policy A',
                bot_user_id: 'bot_a',
                issuer: 'https://a.example.com',
                audience: null,
                subject_pattern: 'sub-a',
                max_ttl_seconds: 600,
                created_at: '2026-01-01T00:00:00Z',
                last_used_at: null,
              },
              {
                id: 'p_b',
                name: 'Policy B',
                bot_user_id: 'bot_b',
                issuer: 'https://b.example.com',
                audience: null,
                subject_pattern: 'sub-b',
                max_ttl_seconds: 600,
                created_at: '2026-01-01T00:00:00Z',
                last_used_at: null,
              },
              {
                id: 'p_orphan',
                name: 'Orphan Policy',
                bot_user_id: null,
                issuer: 'https://orphan.example.com',
                audience: null,
                subject_pattern: 'sub-orphan',
                max_ttl_seconds: 600,
                created_at: '2026-01-01T00:00:00Z',
                last_used_at: null,
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          keys: [
            {
              id: 'k_a',
              name: 'Key A',
              last_four: 'aaaa',
              expires_at: '2027-01-01T00:00:00Z',
              last_used_at: null,
              bot_user_id: 'bot_a',
            },
            {
              id: 'k_b',
              name: 'Key B',
              last_four: 'bbbb',
              expires_at: '2027-01-01T00:00:00Z',
              last_used_at: null,
              bot_user_id: 'bot_b',
            },
            {
              id: 'k_orphan',
              name: 'Orphan Key',
              last_four: 'cccc',
              expires_at: '2027-01-01T00:00:00Z',
              last_used_at: null,
              bot_user_id: null,
            },
          ],
        }),
      };
    });

    mountPanels([
      { ...BASE_PANEL_PROPS, botUserId: 'bot_a' },
      { ...BASE_PANEL_PROPS, botUserId: 'bot_b' },
      { ...BASE_PANEL_PROPS, botUserId: 'bot_c' },
    ]);
    await flush();
    expect(mockFetch).not.toHaveBeenCalled();

    act(() => {
      for (let index = 0; index < 3; index += 1) {
        button('API Keys (kilo_bot_)', panel(index))?.click();
      }
    });
    await flush();

    const keyGets = mockFetch.mock.calls.filter(
      ([url, init]) =>
        String(url).includes('/bot-keys') &&
        ((init as { method?: string } | undefined)?.method ?? 'GET') === 'GET'
    );
    expect(keyGets).toHaveLength(1);
    expect(String(keyGets[0]![0])).toBe('/api/organizations/org_123/bot-keys');
    const keyInit = keyGets[0]![1] as { cache?: string; signal?: AbortSignal };
    expect(keyInit.cache).toBe('no-store');
    expect(keyInit.signal).toBeInstanceOf(AbortSignal);
    expect(panel(0).textContent).toContain('Key A');
    expect(panel(0).textContent).not.toContain('Key B');
    expect(panel(1).textContent).toContain('Key B');
    expect(panel(1).textContent).not.toContain('Key A');
    expect(panel(2).textContent).toContain('No active bot keys bound to this service account yet.');
    expect(panel(2).textContent).not.toContain('Orphan Key');

    act(() => {
      for (let index = 0; index < 3; index += 1) {
        button('OIDC Trust Policies', panel(index))?.click();
      }
    });
    await flush();

    const policyGets = requests('GET').filter(request => request.url.includes('/oidc-policies'));
    expect(policyGets).toHaveLength(1);
    expect(policyGets[0]?.url).toBe('/api/organizations/org_123/oidc-policies');
    expect(panel(0).textContent).toContain('Policy A');
    expect(panel(0).textContent).not.toContain('Policy B');
    expect(panel(1).textContent).toContain('Policy B');
    expect(panel(2).textContent).not.toContain('Orphan Policy');
  });

  it('invalidates the shared org key query once after a key mutation', async () => {
    let keyFetches = 0;
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      const target = String(url);
      if (method === 'GET' && target.includes('/bot-keys')) {
        keyFetches += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            keys:
              keyFetches === 1
                ? [
                    {
                      id: 'k_a',
                      name: 'Key A',
                      last_four: 'aaaa',
                      expires_at: '2027-01-01T00:00:00Z',
                      last_used_at: null,
                      bot_user_id: 'bot_a',
                    },
                  ]
                : [
                    {
                      id: 'k_a',
                      name: 'Key A',
                      last_four: 'aaaa',
                      expires_at: '2027-01-01T00:00:00Z',
                      last_used_at: null,
                      bot_user_id: 'bot_a',
                    },
                    {
                      id: 'k_new',
                      name: 'Primary New Key',
                      last_four: '1111',
                      expires_at: '2027-01-01T00:00:00Z',
                      last_used_at: null,
                      bot_user_id: 'bot_a',
                    },
                    {
                      id: 'k_b_new',
                      name: 'Sibling Fresh Key',
                      last_four: '2222',
                      expires_at: '2027-01-01T00:00:00Z',
                      last_used_at: null,
                      bot_user_id: 'bot_b',
                    },
                  ],
          }),
        };
      }
      if (method === 'POST' && target.includes('/bot-keys')) {
        return { ok: true, status: 201, json: async () => ({ token: 'sample-minted-value' }) };
      }
      return { ok: true, status: 200, json: async () => ({ keys: [], policies: [] }) };
    });

    mountPanels([
      { ...BASE_PANEL_PROPS, botUserId: 'bot_a' },
      { ...BASE_PANEL_PROPS, botUserId: 'bot_b' },
    ]);
    act(() => {
      button('API Keys (kilo_bot_)', panel(0))?.click();
      button('API Keys (kilo_bot_)', panel(1))?.click();
    });
    await flush();
    expect(requests('GET').filter(request => request.url.includes('/bot-keys'))).toHaveLength(1);

    setInputValue(input('sa-key-name-', panel(0)), 'prod-worker');
    submitForm(panel(0));
    await flush();

    expect(requests('POST').filter(request => request.url.includes('/bot-keys'))).toHaveLength(1);
    expect(requests('GET').filter(request => request.url.includes('/bot-keys'))).toHaveLength(2);
    expect(panel(0).textContent).toContain('Primary New Key');
    expect(panel(0).textContent).not.toContain('Sibling Fresh Key');
    expect(panel(1).textContent).toContain('Sibling Fresh Key');
    expect(panel(1).textContent).not.toContain('Primary New Key');
  });

  it('invalidates the shared org policy query once after a policy mutation', async () => {
    let policyFetches = 0;
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      const target = String(url);
      if (method === 'GET' && target.includes('/oidc-policies')) {
        policyFetches += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            policies:
              policyFetches === 1
                ? []
                : [
                    {
                      id: 'p_new',
                      name: 'New Policy',
                      bot_user_id: 'bot_a',
                      issuer: 'https://idp.example.com',
                      audience: null,
                      subject_pattern: 'repo:acme/app:ref:refs/heads/main',
                      max_ttl_seconds: 600,
                      created_at: '2026-01-01T00:00:00Z',
                      last_used_at: null,
                    },
                  ],
          }),
        };
      }
      if (method === 'POST' && target.includes('/oidc-policies')) {
        return { ok: true, status: 201, json: async () => ({ policy: { id: 'p_new' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ keys: [], policies: [] }) };
    });

    mountPanels([
      { ...BASE_PANEL_PROPS, botUserId: 'bot_a' },
      { ...BASE_PANEL_PROPS, botUserId: 'bot_b' },
    ]);
    act(() => {
      button('OIDC Trust Policies', panel(0))?.click();
      button('OIDC Trust Policies', panel(1))?.click();
    });
    await flush();
    expect(requests('GET').filter(request => request.url.includes('/oidc-policies'))).toHaveLength(
      1
    );

    setInputValue(input('sa-oidc-name-', panel(0)), 'prod-deploy-ci');
    setInputValue(input('sa-oidc-sub-', panel(0)), 'repo:acme/app:ref:refs/heads/main');
    submitForm(panel(0));
    await flush();

    expect(requests('POST').filter(request => request.url.includes('/oidc-policies'))).toHaveLength(
      1
    );
    expect(requests('GET').filter(request => request.url.includes('/oidc-policies'))).toHaveLength(
      2
    );
    expect(panel(0).textContent).toContain('New Policy');
  });

  it('isolates cached credential queries across organizations and sessions', async () => {
    mockFetch.mockImplementation(async url => {
      const target = String(url);
      if (target.includes('/oidc-policies')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            policies: [
              {
                id: 'p_1',
                name: target.includes('/org_a/') ? 'Org A Policy' : 'Org B Policy',
                bot_user_id: 'bot_1',
                issuer: 'https://idp.example.com',
                audience: null,
                subject_pattern: 'sub-1',
                max_ttl_seconds: 600,
                created_at: '2026-01-01T00:00:00Z',
                last_used_at: null,
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          keys: [
            {
              id: 'k_1',
              name: target.includes('/org_a/') ? 'Org A Key' : 'Org B Key',
              last_four: '1111',
              expires_at: '2027-01-01T00:00:00Z',
              last_used_at: null,
              bot_user_id: 'bot_1',
            },
          ],
        }),
      };
    });

    mountPanels([
      { organizationId: 'org_a', botUserId: 'bot_1', sessionRef: 'sess_1' },
      { organizationId: 'org_a', botUserId: 'bot_1', sessionRef: 'sess_2' },
      { organizationId: 'org_b', botUserId: 'bot_1', sessionRef: 'sess_1' },
    ]);
    act(() => {
      for (let index = 0; index < 3; index += 1) {
        button('API Keys (kilo_bot_)', panel(index))?.click();
      }
    });
    await flush();

    const gets = mockFetch.mock.calls.filter(
      ([url, init]) =>
        String(url).includes('/bot-keys') &&
        ((init as { method?: string } | undefined)?.method ?? 'GET') === 'GET'
    );
    expect(gets).toHaveLength(3);
    const sessionHeaders = gets.map(
      ([, init]) =>
        (init as { headers?: Record<string, string> }).headers?.[CREDENTIAL_SESSION_HEADER]
    );
    expect(sessionHeaders.filter(value => value === 'sess_1')).toHaveLength(2);
    expect(sessionHeaders.filter(value => value === 'sess_2')).toHaveLength(1);
    expect(panel(0).textContent).toContain('Org A Key');
    expect(panel(1).textContent).toContain('Org A Key');
    expect(panel(2).textContent).toContain('Org B Key');

    act(() => {
      for (let index = 0; index < 3; index += 1) {
        button('OIDC Trust Policies', panel(index))?.click();
      }
    });
    await flush();

    const policyGets = mockFetch.mock.calls.filter(
      ([url, init]) =>
        String(url).includes('/oidc-policies') &&
        ((init as { method?: string } | undefined)?.method ?? 'GET') === 'GET'
    );
    expect(policyGets).toHaveLength(3);
    const policySessionHeaders = policyGets.map(
      ([, init]) =>
        (init as { headers?: Record<string, string> }).headers?.[CREDENTIAL_SESSION_HEADER]
    );
    expect(policySessionHeaders.filter(value => value === 'sess_1')).toHaveLength(2);
    expect(policySessionHeaders.filter(value => value === 'sess_2')).toHaveLength(1);
    expect(panel(0).textContent).toContain('Org A Policy');
    expect(panel(1).textContent).toContain('Org A Policy');
    expect(panel(2).textContent).toContain('Org B Policy');
    expect(panel(0).textContent).not.toContain('Org B Policy');
  });

  it('hides cached rows and surfaces a reauth link when a query fails with an auth error', async () => {
    let fail = false;
    mockFetch.mockImplementation(async url => {
      const target = String(url);
      if (target.includes('/bot-keys')) {
        if (fail) {
          return { ok: false, status: 403, json: async () => ({ error: 'org_sso_required' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            keys: [
              {
                id: 'k_cached',
                name: 'Cached Key',
                last_four: '1111',
                expires_at: '2027-01-01T00:00:00Z',
                last_used_at: null,
                bot_user_id: 'bot_123',
              },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ policies: [] }) };
    });

    const m = mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(m.container.textContent).toContain('Cached Key');

    fail = true;
    await act(async () => {
      await m.client.invalidateQueries({
        queryKey: ['uts-org-bot-keys', 'org_123', 'session_123'],
        exact: true,
      });
    });
    await flush();

    expect(m.container.textContent).not.toContain('Cached Key');
    expect(m.container.textContent).toContain('Failed to load API keys (org_sso_required).');
    const link = Array.from(m.container.querySelectorAll('a')).find(
      anchor => anchor.textContent?.trim() === 'Sign in with SSO'
    );
    expect(link?.getAttribute('href')).toContain('reauth=session_123');
    expect(link?.getAttribute('href')).toContain('sso=true');
  });

  it('removes the cached org query and surfaces reauth when a mutation fails with an auth error', async () => {
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      const target = String(url);
      if (method === 'DELETE') {
        return { ok: false, status: 403, json: async () => ({ error: 'uts_session_stale' }) };
      }
      if (target.includes('/bot-keys')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            keys: [
              {
                id: 'k_1',
                name: 'Key One',
                last_four: '1111',
                expires_at: '2027-01-01T00:00:00Z',
                last_used_at: null,
                bot_user_id: 'bot_123',
              },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ policies: [] }) };
    });

    const m = mount();
    const removeSpy = jest.spyOn(m.client, 'removeQueries');
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();

    const revokeButton = Array.from(m.container.querySelectorAll('button')).find(
      candidate => candidate.getAttribute('aria-label') === 'Revoke bot key'
    );
    expect(revokeButton).toBeDefined();
    act(() => revokeButton?.click());
    await flush();

    expect(removeSpy).toHaveBeenCalledWith({
      queryKey: ['uts-org-bot-keys', 'org_123', 'session_123'],
      exact: true,
    });
    expect(removeSpy).toHaveBeenCalledWith({
      queryKey: ['uts-org-oidc-policies', 'org_123', 'session_123'],
      exact: true,
    });
    expect(m.container.textContent).toContain('Failed to revoke key (uts_session_stale).');
    const link = Array.from(m.container.querySelectorAll('a')).find(
      anchor => anchor.textContent?.trim() === 'Sign in again'
    );
    expect(link?.getAttribute('href')).toContain('reauth=session_123');
  });

  it('treats credential_access_denied as an auth failure and hides both credential caches', async () => {
    let failKeys = false;
    mockFetch.mockImplementation(async url => {
      const target = String(url);
      if (target.includes('/bot-keys')) {
        if (failKeys) {
          return {
            ok: false,
            status: 403,
            json: async () => ({ error: 'credential_access_denied' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            keys: [
              {
                id: 'k_1',
                name: 'Cached Key',
                last_four: '1111',
                expires_at: '2027-01-01T00:00:00Z',
                last_used_at: null,
                bot_user_id: 'bot_123',
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          policies: [
            {
              id: 'p_1',
              name: 'Cached Policy',
              bot_user_id: 'bot_123',
              issuer: 'https://idp.example.com',
              audience: null,
              subject_pattern: 'sub-1',
              max_ttl_seconds: 600,
              created_at: '2026-01-01T00:00:00Z',
              last_used_at: null,
            },
          ],
        }),
      };
    });

    const m = mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    act(() => button('OIDC Trust Policies')?.click());
    await flush();
    expect(m.container.textContent).toContain('Cached Policy');
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(m.container.textContent).toContain('Cached Key');

    failKeys = true;
    await act(async () => {
      await m.client.invalidateQueries({
        queryKey: ['uts-org-bot-keys', 'org_123', 'session_123'],
        exact: true,
      });
    });
    await flush();

    expect(m.container.textContent).not.toContain('Cached Key');
    expect(m.container.textContent).toContain(
      'Failed to load API keys (credential_access_denied).'
    );
    expect(m.client.getQueryData(['uts-org-bot-keys', 'org_123', 'session_123'])).toBeUndefined();
    expect(
      m.client.getQueryData(['uts-org-oidc-policies', 'org_123', 'session_123'])
    ).toBeUndefined();

    const policyGetsBeforeSwitch = requests('GET').filter(request =>
      request.url.includes('/oidc-policies')
    ).length;
    act(() => button('OIDC Trust Policies')?.click());
    await flush();

    expect(m.container.textContent).not.toContain('Cached Policy');
    expect(m.container.textContent).toContain(
      'Failed to load OIDC trust policies (credential_access_denied).'
    );
    expect(requests('GET').filter(request => request.url.includes('/oidc-policies'))).toHaveLength(
      policyGetsBeforeSwitch
    );
  });

  it('clears both credential caches and surfaces reauth when an OIDC policy mutation fails auth', async () => {
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      const target = String(url);
      if (method === 'DELETE') {
        return { ok: false, status: 403, json: async () => ({ error: 'uts_session_stale' }) };
      }
      if (target.includes('/oidc-policies')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            policies: [
              {
                id: 'p_1',
                name: 'Policy One',
                bot_user_id: 'bot_123',
                issuer: 'https://idp.example.com',
                audience: null,
                subject_pattern: 'sub-1',
                max_ttl_seconds: 600,
                created_at: '2026-01-01T00:00:00Z',
                last_used_at: null,
              },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ keys: [] }) };
    });

    const m = mount();
    const removeSpy = jest.spyOn(m.client, 'removeQueries');
    act(() => button('OIDC Trust Policies')?.click());
    await flush();
    expect(m.container.textContent).toContain('Policy One');

    const revokeButton = Array.from(m.container.querySelectorAll('button')).find(
      candidate => candidate.getAttribute('aria-label') === 'Revoke OIDC trust policy'
    );
    expect(revokeButton).toBeDefined();
    act(() => revokeButton?.click());
    await flush();

    expect(removeSpy).toHaveBeenCalledWith({
      queryKey: ['uts-org-bot-keys', 'org_123', 'session_123'],
      exact: true,
    });
    expect(removeSpy).toHaveBeenCalledWith({
      queryKey: ['uts-org-oidc-policies', 'org_123', 'session_123'],
      exact: true,
    });
    expect(m.container.textContent).not.toContain('Policy One');
    expect(m.container.textContent).toContain('Failed to revoke OIDC policy (uts_session_stale).');
    const link = Array.from(m.container.querySelectorAll('a')).find(
      anchor => anchor.textContent?.trim() === 'Sign in again'
    );
    expect(link?.getAttribute('href')).toContain('reauth=session_123');

    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(requests('GET').filter(request => request.url.includes('/bot-keys'))).toHaveLength(0);
    expect(m.container.textContent).toContain('Failed to load API keys (uts_session_stale).');
  });

  it('hides cached OIDC policies and clears both caches when the policy query fails auth', async () => {
    let failPolicies = false;
    mockFetch.mockImplementation(async url => {
      const target = String(url);
      if (target.includes('/oidc-policies')) {
        if (failPolicies) {
          return { ok: false, status: 403, json: async () => ({ error: 'uts_session_stale' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            policies: [
              {
                id: 'p_cached',
                name: 'Cached Policy',
                bot_user_id: 'bot_123',
                issuer: 'https://idp.example.com',
                audience: null,
                subject_pattern: 'sub-1',
                max_ttl_seconds: 600,
                created_at: '2026-01-01T00:00:00Z',
                last_used_at: null,
              },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ keys: [] }) };
    });

    const m = mount();
    act(() => button('OIDC Trust Policies')?.click());
    await flush();
    expect(m.container.textContent).toContain('Cached Policy');

    failPolicies = true;
    await act(async () => {
      await m.client.invalidateQueries({
        queryKey: ['uts-org-oidc-policies', 'org_123', 'session_123'],
        exact: true,
      });
    });
    await flush();

    expect(m.container.textContent).not.toContain('Cached Policy');
    expect(m.container.textContent).toContain(
      'Failed to load OIDC trust policies (uts_session_stale).'
    );
    expect(m.client.getQueryData(['uts-org-bot-keys', 'org_123', 'session_123'])).toBeUndefined();
    expect(
      m.client.getQueryData(['uts-org-oidc-policies', 'org_123', 'session_123'])
    ).toBeUndefined();
    const link = Array.from(m.container.querySelectorAll('a')).find(
      anchor => anchor.textContent?.trim() === 'Sign in again'
    );
    expect(link?.getAttribute('href')).toContain('reauth=session_123');
  });

  it('does not report a failed post-mutation refresh as a mutation failure', async () => {
    let keyFetchCount = 0;
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      const target = String(url);
      if (method === 'POST' && target.includes('/bot-keys')) {
        return { ok: true, status: 201, json: async () => ({ token: 'sample-minted-value' }) };
      }
      if (method === 'GET' && target.includes('/bot-keys')) {
        keyFetchCount += 1;
        if (keyFetchCount > 1) throw new Error('network down');
        return { ok: true, status: 200, json: async () => ({ keys: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ policies: [] }) };
    });

    const m = mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    setInputValue(input('sa-key-name-'), 'prod-worker');
    submitForm();
    await flush();

    expect(
      mockFetch.mock.calls.some(([, init]) => (init as { method?: string })?.method === 'POST')
    ).toBe(true);
    expect(m.container.textContent).toContain('sample-minted-value');
    expect(m.container.textContent).toContain('Network error loading API keys.');
    expect(m.container.textContent).not.toContain('Network error minting API key.');
    expect(m.container.textContent).not.toContain('Failed to mint key');
  });

  it('keeps cached rows visible while a shared query refetches in the background', async () => {
    let resolveRefetch!: (value: unknown) => void;
    const refetchPromise = new Promise(resolve => {
      resolveRefetch = resolve;
    });
    let keyFetchCount = 0;
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      if (method !== 'GET') return { ok: true, status: 200, json: async () => ({ keys: [] }) };
      if (String(url).includes('/bot-keys')) {
        keyFetchCount += 1;
        if (keyFetchCount > 1) return refetchPromise;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            keys: [
              {
                id: 'k_1',
                name: 'Existing Key',
                last_four: '1111',
                expires_at: '2027-01-01T00:00:00Z',
                last_used_at: null,
                bot_user_id: 'bot_123',
              },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ policies: [] }) };
    });

    const m = mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(m.container.textContent).toContain('Existing Key');

    act(() => {
      void m.client.invalidateQueries({
        queryKey: ['uts-org-bot-keys', 'org_123', 'session_123'],
        exact: true,
      });
    });
    await flush();

    expect(m.container.textContent).toContain('Existing Key');
    expect(m.container.textContent).not.toContain('Loading keys...');

    resolveRefetch({
      ok: true,
      status: 200,
      json: async () => ({
        keys: [
          {
            id: 'k_1',
            name: 'Existing Key',
            last_four: '1111',
            expires_at: '2027-01-01T00:00:00Z',
            last_used_at: null,
            bot_user_id: 'bot_123',
          },
        ],
      }),
    });
    await flush();
  });

  it('does not surface a stale non-auth query message alongside an auth failure for the other list', async () => {
    mockFetch.mockImplementation(async url => {
      const target = String(url);
      if (target.includes('/bot-keys')) throw new Error('network down');
      return { ok: false, status: 403, json: async () => ({ error: 'org_sso_required' }) };
    });

    const m = mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(m.container.textContent).toContain('Network error loading API keys.');

    act(() => button('OIDC Trust Policies')?.click());
    await flush();
    expect(m.container.textContent).toContain('org_sso_required');

    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(m.container.textContent).toContain('Failed to load API keys (org_sso_required).');
    expect(m.container.textContent).not.toContain('Network error loading API keys.');
  });

  it('drops a stored auth message when a later failure uses a different auth code', async () => {
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      if (String(url).includes('/bot-keys')) {
        if (method === 'POST') {
          return { ok: false, status: 403, json: async () => ({ error: 'uts_session_stale' }) };
        }
        return { ok: false, status: 403, json: async () => ({ error: 'org_sso_required' }) };
      }
      return { ok: true, status: 200, json: async () => ({ policies: [] }) };
    });

    const m = mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(m.container.textContent).toContain('Failed to load API keys (org_sso_required).');

    setInputValue(input('sa-key-name-'), 'prod-worker');
    submitForm();
    await flush();
    expect(m.container.textContent).toContain('Failed to mint key (uts_session_stale).');

    act(() => button('OIDC Trust Policies')?.click());
    await flush();
    expect(m.container.textContent).toContain(
      'Failed to load OIDC trust policies (uts_session_stale).'
    );
    expect(m.container.textContent).not.toContain('org_sso_required');

    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(m.container.textContent).toContain('Failed to load API keys (uts_session_stale).');
    expect(m.container.textContent).not.toContain('org_sso_required');
  });

  it('treats malformed error response bodies as refusals without a code', async () => {
    mockFetch.mockImplementation(async url => {
      if (String(url).includes('/bot-keys')) {
        return { ok: false, status: 403, json: async () => null };
      }
      return { ok: false, status: 403, json: async () => ({ error: 42 }) };
    });

    const m = mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(m.container.textContent).toContain('Failed to load API keys (403).');
    expect(m.container.textContent).not.toContain('Network error loading API keys.');

    act(() => button('OIDC Trust Policies')?.click());
    await flush();
    expect(m.container.textContent).toContain('Failed to load OIDC trust policies (403).');
    expect(m.container.textContent).not.toContain('Network error loading OIDC trust policies.');
  });

  it('clears reauth mode when the organization changes', async () => {
    mockFetch.mockImplementation(async url => {
      if (String(url).includes('/org_123/')) {
        return { ok: false, status: 403, json: async () => ({ error: 'org_sso_required' }) };
      }
      throw new Error('network down');
    });

    const m = mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(m.container.querySelector('a')?.textContent).toBe('Sign in with SSO');

    await act(async () => {
      m.root.render(
        createElement(
          QueryClientProvider,
          { client: m.client },
          createElement(
            'div',
            { key: 0, 'data-panel': '0' },
            createElement(ServiceAccountCredentialsPanel, {
              ...BASE_PANEL_PROPS,
              organizationId: 'org_456',
            })
          )
        )
      );
    });
    await flush();

    expect(m.container.textContent).toContain('Network error loading API keys.');
    expect(m.container.querySelector('a')).toBeNull();
  });

  it('aborts an in-flight mint and hides its token when the session retires', async () => {
    const pending = Promise.withResolvers<{
      ok: boolean;
      status: number;
      json: () => Promise<{ token: string }>;
    }>();
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      if (method === 'POST') return pending.promise;
      return { ok: true, status: 200, json: async () => ({ keys: [] }) };
    });

    const m = mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    setInputValue(input('sa-key-name-'), 'prod-worker');
    submitForm();
    await flush();

    const postCall = mockFetch.mock.calls.find(
      ([, init]) => (init as { method?: string } | undefined)?.method === 'POST'
    );
    expect(postCall).toBeDefined();
    const signal = (postCall![1] as { signal?: AbortSignal }).signal;
    expect(signal).toBeDefined();

    await act(async () => {
      const event = new window.Event('storage');
      Object.assign(event, {
        key: 'nextauth.message',
        newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
      });
      window.dispatchEvent(event);
    });
    expect(signal?.aborted).toBe(true);

    await act(async () => {
      pending.resolve({
        ok: true,
        status: 201,
        json: async () => ({ token: 'post-retire-secret' }),
      });
      await pending.promise;
    });
    await flush();

    expect(m.container.textContent).not.toContain('post-retire-secret');
    expect(m.container.textContent).toContain('Your session changed.');
    expect(m.container.textContent).toContain('Reload page');
    expect(m.container.textContent).not.toContain('No active bot keys bound');
  });

  it('clears the submitting key state when the session changes mid-mint', async () => {
    const pending = Promise.withResolvers<{
      ok: boolean;
      status: number;
      json: () => Promise<unknown>;
    }>();
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      if (method === 'POST') return pending.promise;
      return { ok: true, status: 200, json: async () => ({ keys: [], policies: [] }) };
    });

    const m = mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    setInputValue(input('sa-key-name-'), 'prod-worker');
    submitForm();
    await flush();
    expect(button('Minting...', panel(0))?.disabled).toBe(true);

    await act(async () => {
      m.root.render(
        createElement(
          QueryClientProvider,
          { client: m.client },
          createElement(
            'div',
            { key: 0, 'data-panel': '0' },
            createElement(ServiceAccountCredentialsPanel, {
              ...BASE_PANEL_PROPS,
              sessionRef: 'session_other',
            })
          )
        )
      );
    });
    await flush();

    const mintButton = button('Mint Bot Key', panel(0));
    expect(mintButton).toBeDefined();
    expect(mintButton?.disabled).toBe(false);
    expect(panel(0).textContent).not.toContain('Minting...');

    await act(async () => {
      pending.resolve({ ok: false, status: 500, json: async () => ({}) });
      await pending.promise;
    });
    await flush();
  });

  it('clears the submitting policy state when the organization changes mid-create', async () => {
    const pending = Promise.withResolvers<{
      ok: boolean;
      status: number;
      json: () => Promise<unknown>;
    }>();
    mockFetch.mockImplementation(async (url, init) => {
      const method = (init as { method?: string } | undefined)?.method ?? 'GET';
      if (method === 'POST') return pending.promise;
      return { ok: true, status: 200, json: async () => ({ keys: [], policies: [] }) };
    });

    const m = mount();
    act(() => button('OIDC Trust Policies')?.click());
    await flush();
    setInputValue(input('sa-oidc-name-'), 'prod-deploy-ci');
    setInputValue(input('sa-oidc-sub-'), 'repo:acme/app:ref:refs/heads/main');
    submitForm();
    await flush();
    expect(button('Adding Policy...', panel(0))?.disabled).toBe(true);

    await act(async () => {
      m.root.render(
        createElement(
          QueryClientProvider,
          { client: m.client },
          createElement(
            'div',
            { key: 0, 'data-panel': '0' },
            createElement(ServiceAccountCredentialsPanel, {
              ...BASE_PANEL_PROPS,
              organizationId: 'org_456',
            })
          )
        )
      );
    });
    await flush();

    const addButton = button('Add OIDC Trust Policy', panel(0));
    expect(addButton).toBeDefined();
    expect(addButton?.disabled).toBe(false);
    expect(panel(0).textContent).not.toContain('Adding Policy...');

    await act(async () => {
      pending.resolve({ ok: false, status: 500, json: async () => ({}) });
      await pending.promise;
    });
    await flush();
  });

  it('shows a stale session reload state instead of empty lists after bfcache restore', async () => {
    const m = mount();
    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(m.container.textContent).toContain(
      'No active bot keys bound to this service account yet.'
    );

    await act(async () => {
      const event = new window.Event('pageshow');
      Object.assign(event, { persisted: true });
      window.dispatchEvent(event);
    });
    await flush();

    expect(m.container.textContent).toContain('Your session changed.');
    expect(m.container.textContent).toContain('Reload page');
    expect(m.container.textContent).not.toContain('No active bot keys bound');
    expect(m.container.querySelector('form')).toBeNull();

    act(() => button('OIDC Trust Policies')?.click());
    await flush();
    expect(m.container.textContent).toContain(
      'Your session changed. Reload this page to view or manage OIDC trust policies.'
    );
    expect(m.container.textContent).not.toContain('No active OIDC trust policies');
  });

  it('does not fetch and shows sign-in-again errors when sessionRef is null', async () => {
    const m = mount({ sessionRef: null });
    await flush();
    expect(mockFetch).not.toHaveBeenCalled();

    act(() => button('API Keys (kilo_bot_)')?.click());
    await flush();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(m.container.textContent).toContain(
      'Sign in again to view or mint organization bot keys.'
    );
    let link = Array.from(m.container.querySelectorAll('a')).find(
      anchor => anchor.textContent?.trim() === 'Sign in again'
    );
    expect(link?.getAttribute('href')).toBe(
      '/api/auth/uts/start?callbackPath=%2Forganizations%2Forg_123%2Fservice-accounts'
    );

    act(() => button('OIDC Trust Policies')?.click());
    await flush();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(m.container.textContent).toContain(
      'Sign in again to view or manage OIDC trust policies.'
    );
    link = Array.from(m.container.querySelectorAll('a')).find(
      anchor => anchor.textContent?.trim() === 'Sign in again'
    );
    expect(link?.getAttribute('href')).toBe(
      '/api/auth/uts/start?callbackPath=%2Forganizations%2Forg_123%2Fservice-accounts'
    );
  });
});
