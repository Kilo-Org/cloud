import {
  buildContentSecurityPolicy,
  getConfiguredConnectSrcOrigins,
  getConfiguredContentSecurityPolicyHeader,
  getContentSecurityPolicyHeaderName,
  getContentSecurityPolicyMode,
} from '@/lib/security-headers';

function getPolicyDirective(policy: string, directive: string): string {
  return policy.split('; ').find(entry => entry.startsWith(`${directive} `)) ?? '';
}

describe('security headers', () => {
  it('builds CSP with required third-party sources', () => {
    const policy = buildContentSecurityPolicy({
      connectSrcUrls: ['wss://cloud-agent.example.com/socket'],
    });

    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("script-src 'self' 'unsafe-inline'");
    expect(policy).toContain('https://js.stripe.com');
    expect(policy).toContain('https://*.js.stripe.com');
    expect(policy).toContain('https://api.stripe.com');
    expect(policy).toContain('https://hooks.stripe.com');
    expect(policy).toContain('https://login.kilo.ai');
    expect(policy).toContain('https://login-test.kilo.ai');
    expect(policy).toContain('https://www.googletagmanager.com');
    expect(policy).toContain('https://utt.impactcdn.com');
    expect(policy).toMatch(/script-src [^;]*https:\/\/challenges\.cloudflare\.com/);
    expect(policy).toMatch(/frame-src [^;]*https:\/\/challenges\.cloudflare\.com/);
    expect(policy).toMatch(/script-src [^;]*https:\/\/e\.kilo\.ai/);
    expect(policy).toMatch(/connect-src [^;]*https:\/\/e\.kilo\.ai/);
    expect(policy).toContain('https://widget.usepylon.com');
    expect(policy).toContain('https://assets.churnkey.co');
    expect(policy).toContain('https://api.churnkey.co');
    expect(policy).toContain('https://*.churnkey.co');
    expect(policy).toContain('https://www.gravatar.com');
    expect(policy).toContain('https://secure.gravatar.com');
    expect(policy).toContain('https://gravatar.com');
    expect(policy).toContain('https://media.licdn.com');
    expect(policy).toContain('https://cdn.discordapp.com');
    expect(policy).toContain('https://gitlab.com');
    expect(policy).toContain('https://openrouter.ai');
    expect(policy).toContain('https://cdn.jsdelivr.net');
    expect(policy).toContain('https://unpkg.com');
    expect(policy).toContain('https://www.youtube.com');
    expect(policy).toContain("'wasm-unsafe-eval'");
    expect(policy).toContain('wss://cloud-agent.example.com');
  });

  it('allows Kilo Chat R2 attachment URLs for fetching and rendered images', () => {
    const r2Origin = 'https://e115e769bcdd4c3d66af59d3332cb394.r2.cloudflarestorage.com';
    const policy = buildContentSecurityPolicy();

    expect(getPolicyDirective(policy, 'connect-src').split(' ')).toContain(r2Origin);
    expect(getPolicyDirective(policy, 'img-src').split(' ')).toContain(r2Origin);
  });

  it('permits same-origin WASM without adding data URLs to connect-src', () => {
    const policy = buildContentSecurityPolicy();

    expect(getPolicyDirective(policy, 'connect-src').split(' ')).toContain("'self'");
    expect(getPolicyDirective(policy, 'connect-src').split(' ')).not.toContain('data:');
    expect(getPolicyDirective(policy, 'script-src')).toContain("'wasm-unsafe-eval'");
  });

  it('aligns Turnstile CSP sources with Cloudflare documentation', () => {
    const policy = buildContentSecurityPolicy();

    expect(policy).toMatch(/script-src [^;]*https:\/\/challenges\.cloudflare\.com/);
    expect(policy).toMatch(/frame-src [^;]*https:\/\/challenges\.cloudflare\.com/);
    expect(policy).toMatch(/connect-src [^;]*'self'/);
    expect(policy).not.toMatch(/connect-src [^;]*https:\/\/challenges\.cloudflare\.com/);
    expect(policy).not.toMatch(/img-src [^;]*https:\/\/challenges\.cloudflare\.com/);
  });

  it('adds development-only sources only in development mode', () => {
    const productionPolicy = buildContentSecurityPolicy({ isDevelopment: false });
    const developmentPolicy = buildContentSecurityPolicy({ isDevelopment: true });

    expect(productionPolicy).not.toContain("'unsafe-eval'");
    expect(productionPolicy).not.toContain('ws://localhost:*');
    expect(developmentPolicy).toContain("'unsafe-eval'");
    expect(developmentPolicy).toContain('ws://localhost:*');
  });

  it('derives configured connect-src origins from public URLs', () => {
    const env: Record<string, string | undefined> = {
      NEXT_PUBLIC_SENTRY_DSN: 'https://publickey@o123.ingest.example.com/456',
      NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL: 'wss://next-agent.example.com/path',
      NEXT_PUBLIC_SESSION_INGEST_WS_URL: 'wss://ingest.example.com/path',
    };

    expect(getConfiguredConnectSrcOrigins(env)).toEqual([
      'https://o123.ingest.example.com',
      'wss://next-agent.example.com',
      'wss://ingest.example.com',
    ]);
  });

  it('derives ws:// session-sync origins for non-HTTPS development URLs', () => {
    expect(
      getConfiguredConnectSrcOrigins({
        NODE_ENV: 'development',
        NEXT_PUBLIC_SESSION_SYNC_URL: 'http://localhost:8791',
      })
    ).toEqual(['http://localhost:8791', 'ws://localhost:8791']);
  });

  it.each(['production', 'test', undefined])(
    'excludes preview relay permissions from CSP outside development: %s',
    nodeEnv => {
      const origins = getConfiguredConnectSrcOrigins({
        NODE_ENV: nodeEnv,
        NEXT_PUBLIC_SESSION_SYNC_URL: 'https://preview-relay.example.com/path',
      });
      const policy = buildContentSecurityPolicy({ connectSrcUrls: origins });

      expect(getPolicyDirective(policy, 'connect-src')).not.toContain('preview-relay.example.com');
    }
  );

  it('reflects changes to the deployment mode and each connect-src URL', () => {
    const previousEnv = process.env;
    const env: typeof previousEnv = {
      ...previousEnv,
      NODE_ENV: 'production',
      CSP_MODE: 'report-only',
      NEXT_PUBLIC_SENTRY_DSN: undefined,
      NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL: undefined,
      NEXT_PUBLIC_SESSION_INGEST_WS_URL: undefined,
      NEXT_PUBLIC_SESSION_SYNC_URL: undefined,
    };
    process.env = env;
    try {
      expect(getConfiguredContentSecurityPolicyHeader()?.headerName).toBe(
        'Content-Security-Policy-Report-Only'
      );
      env.CSP_MODE = 'enforce';
      expect(getConfiguredContentSecurityPolicyHeader()?.headerName).toBe(
        'Content-Security-Policy'
      );

      env.NEXT_PUBLIC_SENTRY_DSN = 'https://publickey@o123.ingest.example.test/456';
      expect(getConfiguredContentSecurityPolicyHeader()?.headerValue).toContain(
        'https://o123.ingest.example.test'
      );
      env.NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL = 'wss://agent.example.test/path';
      expect(getConfiguredContentSecurityPolicyHeader()?.headerValue).toContain(
        'wss://agent.example.test'
      );
      env.NEXT_PUBLIC_SESSION_INGEST_WS_URL = 'wss://ingest.example.test/path';
      expect(getConfiguredContentSecurityPolicyHeader()?.headerValue).toContain(
        'wss://ingest.example.test'
      );
      Object.assign(env, { NODE_ENV: 'development' });
      expect(getConfiguredContentSecurityPolicyHeader()?.headerValue).toContain("'unsafe-eval'");
      env.NEXT_PUBLIC_SESSION_SYNC_URL = 'https://sync.example.test/path';
      expect(getConfiguredContentSecurityPolicyHeader()?.headerValue).toContain(
        'wss://sync.example.test'
      );

      env.CSP_MODE = 'off';
      expect(getConfiguredContentSecurityPolicyHeader()).toBeNull();
    } finally {
      process.env = previousEnv;
    }
  });

  it('supports enforcement, report-only, and off modes', () => {
    expect(getContentSecurityPolicyMode({})).toBe('report-only');
    expect(getContentSecurityPolicyHeaderName('report-only')).toBe(
      'Content-Security-Policy-Report-Only'
    );
    expect(getContentSecurityPolicyMode({ CSP_MODE: 'enforce' })).toBe('enforce');
    expect(getContentSecurityPolicyHeaderName('enforce')).toBe('Content-Security-Policy');
    expect(getContentSecurityPolicyMode({ CSP_MODE: 'report-only' })).toBe('report-only');
    expect(getContentSecurityPolicyMode({ CSP_MODE: 'off' })).toBe('off');
    expect(getContentSecurityPolicyHeaderName('off')).toBeNull();
    expect(getContentSecurityPolicyMode({ CSP_MODE: 'unexpected' })).toBe('report-only');
  });
});
