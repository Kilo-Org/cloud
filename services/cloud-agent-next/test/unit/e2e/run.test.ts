import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDeployedScenarioEnvironment } from '../../e2e/capabilities-deployed.js';
import { DEFAULT_CONFIG, resolveStreamTicket, trpcCall } from '../../e2e/client.js';

import {
  buildDeployedConfig,
  exitCodeFor,
  exitCodeForResults,
  explicitAllocationApiError,
  explicitAllocationProfileError,
  explicitAllocationScenarioError,
  parseArgs,
  requireScenarioApi,
  resultOutcome,
} from '../../e2e/run.js';
import type { LifecycleResult } from '../../e2e/lifecycle.js';
import { SHARED_SCENARIOS } from '../../e2e/scenarios-shared.js';

describe('run allocation option', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    'aws-ec2-4g',
    'cloudflare-containers-standard-3',
    'cloudflare-containers-standard-4',
  ] as const)('accepts the known allocation %s', allocation => {
    expect(parseArgs([`--allocation=${allocation}`, 'cold-hot', 'echo:hi'])).toMatchObject({
      lifecycle: 'cold-hot',
      allocation,
    });
  });

  it('omits allocation when the flag is absent', () => {
    expect(parseArgs(['cold-hot', 'echo:hi'])).not.toHaveProperty('allocation');
  });

  it.each(['vercel-medium', 'vercel-small', 'cloudflare-shared'])(
    'rejects the unknown or retired allocation key %s',
    allocation => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(parseArgs([`--allocation=${allocation}`, 'cold-hot', 'echo:hi'])).toBeNull();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('invalid --allocation value'));
    }
  );

  it('refuses an explicit allocation on the Docker local profile before side effects', () => {
    expect(
      explicitAllocationProfileError({
        allocation: 'cloudflare-containers-standard-4',
        profile: 'local',
      })
    ).toMatch(/local-http or deployed/);
    expect(
      explicitAllocationProfileError({
        allocation: 'cloudflare-containers-standard-4',
        profile: 'local-http',
      })
    ).toBeUndefined();
    expect(
      explicitAllocationProfileError({
        allocation: 'cloudflare-containers-standard-4',
        profile: 'deployed',
      })
    ).toBeUndefined();
    expect(
      explicitAllocationProfileError({ allocation: undefined, profile: 'local' })
    ).toBeUndefined();
  });

  it('refuses an explicit allocation on the legacy API', () => {
    expect(
      explicitAllocationApiError({ allocation: 'cloudflare-containers-standard-4', api: 'legacy' })
    ).toMatch(/unified API/);
    expect(
      explicitAllocationApiError({ allocation: 'cloudflare-containers-standard-4', api: 'unified' })
    ).toBeUndefined();
    expect(
      explicitAllocationApiError({ allocation: 'cloudflare-containers-standard-4', api: undefined })
    ).toBeUndefined();
    expect(explicitAllocationApiError({ allocation: undefined, api: 'legacy' })).toBeUndefined();
  });

  it('refuses an explicit allocation for a scenario that never observes the sandbox', () => {
    // `cold` observes the physical sandbox; `cold-hot` never inspects it, so an
    // explicit allocation would be unverifiable there.
    expect(SHARED_SCENARIOS['cold'].requires).toContain('sessionSandbox');
    expect(SHARED_SCENARIOS['cold-hot'].requires).not.toContain('sessionSandbox');
    expect(
      explicitAllocationScenarioError({
        allocation: 'cloudflare-containers-standard-4',
        requires: SHARED_SCENARIOS['cold-hot'].requires,
      })
    ).toMatch(/observes the physical sandbox/);
    expect(
      explicitAllocationScenarioError({
        allocation: 'cloudflare-containers-standard-4',
        requires: SHARED_SCENARIOS['cold'].requires,
      })
    ).toBeUndefined();
    expect(
      explicitAllocationScenarioError({ allocation: undefined, requires: [] })
    ).toBeUndefined();
  });
});

describe('run timeout option', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts an overall timeout for a shared long-running scenario', () => {
    expect(parseArgs(['--timeout-ms=1234', 'long-conversation', '_'])).toMatchObject({
      lifecycle: 'long-conversation',
      timeoutMs: 1234,
    });
  });

  it('accepts an overall timeout for a shared scenario', () => {
    expect(parseArgs(['--timeout-ms=300000', 'cold-hot', 'echo:hi'])).toMatchObject({
      lifecycle: 'cold-hot',
      timeoutMs: 300000,
    });
  });

  it('accepts an overall timeout for a scenario moved into the shared registry', () => {
    expect(parseArgs(['--timeout-ms=1234', 'hot', 'echo:hi'])).toMatchObject({
      lifecycle: 'hot',
      timeoutMs: 1234,
    });
  });

  it('rejects timeout overrides for a name absent from the shared registry', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(parseArgs(['--timeout-ms=1234', 'cold-resume', '_'])).toBeNull();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('--timeout-ms is only supported'));
  });

  it('accepts a timeout override for exactly the shared registry names', () => {
    for (const name of Object.keys(SHARED_SCENARIOS)) {
      expect(parseArgs([`--timeout-ms=1000`, name, '_'])).toMatchObject({
        lifecycle: name,
        timeoutMs: 1000,
      });
    }
  });
});

describe('requireScenarioApi (matrix fail-fast contract)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const stubExit = () => vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

  it('exits 2 with the resolver message for a matrix request that conflicts with the pin', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = stubExit();

    requireScenarioApi({ name: 'callback-completion', defaultApi: 'legacy' }, 'unified');

    expect(exit).toHaveBeenCalledWith(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('requires the legacy API'));
  });

  it('returns the resolved API for non-conflicting matrix requests so the run continues', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = stubExit();

    expect(requireScenarioApi({ name: 'cold-hot' }, undefined)).toBe('unified');
    expect(requireScenarioApi({ name: 'cold-hot' }, 'legacy')).toBe('legacy');
    expect(
      requireScenarioApi({ name: 'callback-completion', defaultApi: 'legacy' }, undefined)
    ).toBe('legacy');
    expect(
      requireScenarioApi({ name: 'callback-completion', defaultApi: 'legacy' }, 'legacy')
    ).toBe('legacy');

    expect(exit).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

describe('matrix stale-name contract', () => {
  it('resolves every smoke matrix name from the shared registry', () => {
    // Mirrors the smoke runner's hard-failure rule: a name absent from
    // `SHARED_SCENARIOS` is an unknown lifecycle, never a silent skip.
    for (const name of ['cold-hot', 'cold', 'hot', 'queue-while-busy', 'auth-reject']) {
      expect(SHARED_SCENARIOS[name]).toBeDefined();
    }
  });
});

function scenarioResult(overrides: Partial<LifecycleResult>): LifecycleResult {
  return {
    name: 'probe',
    conversation: '_',
    ok: true,
    message: 'x',
    events: [],
    durationMs: 0,
    ...overrides,
  };
}

describe('resultOutcome', () => {
  it('classifies a pass', () => {
    expect(resultOutcome(scenarioResult({ ok: true }))).toBe('pass');
  });

  it('classifies a failure', () => {
    expect(resultOutcome(scenarioResult({ ok: false }))).toBe('failure');
  });

  it('classifies a not-ok, unsupported result as unsupported', () => {
    expect(resultOutcome(scenarioResult({ ok: false, unsupported: true }))).toBe('unsupported');
  });

  it('treats an explicit unsupported: false as a failure', () => {
    expect(resultOutcome(scenarioResult({ ok: false, unsupported: false }))).toBe('failure');
  });
});

describe('exitCodeFor', () => {
  it('returns 0 for a pass', () => {
    expect(exitCodeFor(scenarioResult({ ok: true }))).toBe(0);
  });

  it('returns 2 for unsupported', () => {
    expect(exitCodeFor(scenarioResult({ ok: false, unsupported: true }))).toBe(2);
  });

  it('returns 1 for a failure', () => {
    expect(exitCodeFor(scenarioResult({ ok: false }))).toBe(1);
  });
});

describe('exitCodeForResults', () => {
  const pass = scenarioResult({ name: 'pass', ok: true });
  const failure = scenarioResult({ name: 'failure', ok: false });
  const unsupported = scenarioResult({ name: 'unsupported', ok: false, unsupported: true });

  it('returns 0 for an empty set', () => {
    expect(exitCodeForResults([])).toBe(0);
  });

  it('returns 0 when every scenario passed', () => {
    expect(exitCodeForResults([pass, { ...pass, name: 'pass-2' }])).toBe(0);
  });

  it('returns 2 when only unsupported scenarios are present', () => {
    expect(exitCodeForResults([pass, unsupported])).toBe(2);
  });

  it('returns 1 for a mixed failure and unsupported set (failure wins)', () => {
    expect(exitCodeForResults([unsupported, failure])).toBe(1);
  });

  it('returns 1 when a failure accompanies passes', () => {
    expect(exitCodeForResults([pass, failure, unsupported])).toBe(1);
  });

  it('returns 0 when every unsupported result is in the expected set', () => {
    const expected = new Set(['unsupported']);
    expect(exitCodeForResults([pass, unsupported], { expectedUnsupported: expected })).toBe(0);
  });

  it('returns 2 for an unsupported result outside the expected set', () => {
    const expected = new Set(['other']);
    expect(exitCodeForResults([pass, unsupported], { expectedUnsupported: expected })).toBe(2);
  });

  it('still returns 1 when a failure accompanies an expected unsupported result', () => {
    const expected = new Set(['unsupported']);
    expect(exitCodeForResults([unsupported, failure], { expectedUnsupported: expected })).toBe(1);
  });
});

describe('buildDeployedConfig', () => {
  const auth = {
    token: 'deployed-token-value',
    identity: { userId: 'usr_deployed', email: 'deployed@example.test' },
  };
  const env = {
    workerUrl: 'https://worker.example.test',
    backendUrl: 'https://backend.example.test',
    fakeLlmUrl: 'https://fake.example.test',
    authFile: '/tmp/auth.json',
    fakeLlmAdminToken: 'admin-token',
    e2eInternalApiSecret: 'e2e-internal-secret-0123456789',
    auth,
  };

  it('keeps the source bearer out of the Worker config', () => {
    const config = buildDeployedConfig(env);

    expect(config).not.toHaveProperty('bearerToken');
    expect(config.getBearerToken).toBeTypeOf('function');
    expect(config).not.toHaveProperty('nextAuthSecret');
    expect('expectControlPlane' in config).toBe(false);
    expect(config.user).not.toHaveProperty('api_token_pepper');
    expect(config.user).toEqual({ id: 'usr_deployed', email: 'deployed@example.test' });
  });

  it('treats empty deployed overrides as unset so the defaults apply', () => {
    const config = buildDeployedConfig(env, { gitUrl: '', model: '' });

    expect(config.gitUrl).toBe(DEFAULT_CONFIG.gitUrl);
    expect(config.model).toBe(DEFAULT_CONFIG.model);
  });

  async function startServer(listener: RequestListener) {
    const server = createServer(listener);
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture port');
    return {
      origin: `http://127.0.0.1:${address.port}`,
      async close() {
        const closed = once(server, 'close');
        server.close();
        await closed;
      },
    };
  }

  it('routes the source bearer only to the backend, uses control tokens at the Worker, and stops at redirects', async () => {
    const redirectHits: string[] = [];
    const backendCalls: Array<[string | undefined, boolean]> = [];
    const workerCalls: Array<[string | undefined, string | undefined, boolean]> = [];
    let redirectBackend = false;
    let redirectWorker = false;
    const backend = await startServer((req, res) => {
      if (req.url === '/redirect-trap') {
        redirectHits.push('backend');
        res.writeHead(200).end();
        return;
      }
      backendCalls.push([req.url, req.headers.authorization === `Bearer ${auth.token}`]);
      if (redirectBackend) {
        res.writeHead(307, { Location: '/redirect-trap' }).end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify(
          req.url === '/api/cloud-agent-next/token'
            ? { token: 'fixture-control', expiresAt: new Date(Date.now() + 600_000).toISOString() }
            : { ticket: 'fixture-ticket' }
        )
      );
    });
    try {
      const worker = await startServer((req, res) => {
        workerCalls.push([
          req.method,
          req.url,
          req.headers.authorization === 'Bearer fixture-control',
        ]);
        if (redirectWorker) {
          res.writeHead(307, { Location: `${backend.origin}/redirect-trap` }).end();
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        const payload =
          req.url === '/__e2e/callbacks'
            ? {
                token: 'fixture-callback',
                callbackUrl: `${worker.origin}/__e2e/callbacks/fixture-callback`,
              }
            : req.url?.startsWith('/__e2e/inspect/')
              ? { logicalSandboxId: 'fixture', physicalProviderRef: null, physicalState: null }
              : req.url?.startsWith('/__e2e/callbacks/')
                ? { records: [] }
                : { result: { data: { ok: true } } };
        res.end(JSON.stringify(payload));
      });
      try {
        const fixture = { ...env, workerUrl: worker.origin, backendUrl: backend.origin };
        const config = buildDeployedConfig(fixture);
        const surface = createDeployedScenarioEnvironment({
          surfaceUrl: config.workerUrl,
          internalApiSecret: config.internalApiSecret,
          getBearerToken: config.getBearerToken,
        });
        const session = { cloudAgentSessionId: 'fixture-session', kiloSessionId: 'fixture-root' };
        await expect(trpcCall(config, 'getSession', {})).resolves.toEqual({ ok: true });
        await expect(resolveStreamTicket(config, session.cloudAgentSessionId)).resolves.toBe(
          'fixture-ticket'
        );
        await expect(surface.sessionSandbox!.currentContainer(session)).resolves.toBeNull();
        const callback = await surface.callbacks!.open();
        await expect(callback.records()).resolves.toEqual([]);
        await callback.close();
        expect(backendCalls).toEqual([
          ['/api/cloud-agent-next/token', true],
          ['/api/cloud-agent-next/sessions/stream-ticket', true],
        ]);
        expect(workerCalls).toEqual([
          ['POST', '/trpc/getSession', true],
          ['GET', '/__e2e/inspect/allocation/fixture-session', true],
          ['POST', '/__e2e/callbacks', true],
          ['GET', '/__e2e/callbacks/fixture-callback', true],
          ['DELETE', '/__e2e/callbacks/fixture-callback', true],
        ]);

        redirectBackend = true;
        await expect(buildDeployedConfig(fixture).getBearerToken()).rejects.toThrow(/HTTP 307/);
        await expect(resolveStreamTicket(config, session.cloudAgentSessionId)).rejects.toThrow(
          /HTTP 307/
        );
        redirectWorker = true;
        await expect(surface.callbacks!.open()).rejects.toThrow(/307/);
        expect(redirectHits).toEqual([]);
      } finally {
        await worker.close();
      }
    } finally {
      await backend.close();
    }
  });

  it('carries the resolved e2e internal secret for prepare and the surface', () => {
    const config = buildDeployedConfig(env);
    expect(config.internalApiSecret).toBe('e2e-internal-secret-0123456789');
  });

  it('skips the balance check so the deployed user needs no funding', () => {
    const config = buildDeployedConfig(env);
    expect(config.skipBalanceCheck).toBe(true);
  });

  it('omits email when the deployed identity does not carry one', () => {
    const config = buildDeployedConfig({
      ...env,
      auth: { ...auth, identity: { userId: 'usr_deployed', email: undefined } },
    });

    expect(config.user).toEqual({ id: 'usr_deployed' });
    expect('email' in config.user).toBe(false);
  });
});
