import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRedactor, loadSmokeConfig, sanitizeEvidence, SmokeConfigError } from './config';
import {
  compareSmokeContent,
  createSmokeClient,
  SmokeHttpError,
  smokeIdempotencyKey,
  type SmokeFetch,
} from './client';
import {
  buildSmokeEvidence,
  createSmokeManifest,
  createSmokeState,
  loadSmokeState,
  mergePhaseRun,
  renderSmokeEvidenceMarkdown,
  saveSmokeState,
  writeSmokeReport,
} from './report';
import { createSmokeRunner, SmokeFlowAbort } from './runner';
import {
  listAllTasks,
  paginateTaskList,
  readConfigurationJournal,
  readTaskJournal,
} from './flow-helpers';
import { buildLocalAiSessionEnv } from './local-ai';
import type { SmokeCaseResult, SmokeTaskManifest } from './types';

const TOKEN_A = 'test-token-a-1234567890';
const TOKEN_B = 'test-token-b-0987654321';
const TOKEN_U = 'test-token-u-abcdefghij';
const FRESH_TOKEN = 'test-fresh-a-zyxwvutsrq';

function baseEnv(
  overrides: Record<string, string | undefined> = {}
): Record<string, string | undefined> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('KFACTORY_M0_'))
  );
  return {
    ...inherited,
    KFACTORY_M0_BASE_URL: 'https://app.kilo.ai',
    KFACTORY_M0_ORG_X_ID: '11111111-1111-4111-8111-111111111111',
    KFACTORY_M0_ORG_Y_ID: '22222222-2222-4222-8222-222222222222',
    KFACTORY_M0_TOKEN_A: TOKEN_A,
    KFACTORY_M0_TOKEN_B: TOKEN_B,
    KFACTORY_M0_TOKEN_UNGRANTED: TOKEN_U,
    ...overrides,
  };
}

function sampleTaskManifest(workspaceKey: SmokeTaskManifest['workspaceKey']): SmokeTaskManifest {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    label: 'sample task',
    workspaceKey,
    version: 2,
    currentRevisionId: '44444444-4444-4444-8444-444444444444',
    currentPrompt: 'PRIVATE_PROMPT_TEXT',
    currentState: 'planned',
    historical: [],
    milestones: [],
    units: [],
    documents: [],
    handoffs: [],
    messages: [],
    transitions: [],
    journalEntries: [],
    journalNextCursor: null,
  };
}

describe('KFactory M0 smoke harness unit behavior', () => {
  it('loads scoped configuration, reads token files and rejects invalid settings without echoing secrets', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kfactory-m0-config-'));
    const tokenFile = path.join(dir, 'token-b.txt');
    writeFileSync(tokenFile, `${TOKEN_B}\n`);
    const config = loadSmokeConfig(
      baseEnv({
        KFACTORY_M0_TOKEN_B: undefined,
        KFACTORY_M0_TOKEN_B_FILE: tokenFile,
        KFACTORY_M0_TOKEN_A_FRESH: FRESH_TOKEN,
        KFACTORY_M0_BASE_URL: 'https://app.kilo.ai/',
        KFACTORY_M0_DEPLOYMENT_SHA: 'ABCDEF1234567',
        KFACTORY_M0_SCHEMA_MIGRATIONS: '16',
        KFACTORY_M0_REPORT_DIR: dir,
      }),
      { requireTokens: true, cwd: process.cwd() }
    );
    expect(config.baseUrl).toBe('https://app.kilo.ai');
    expect(config.actors.a.tokenSource).toBe('env');
    expect(config.actors.b.tokenSource).toBe('file');
    expect(config.actors.b.token).toBe(TOKEN_B);
    expect(config.freshActorTokenA).toBe(FRESH_TOKEN);
    expect(config.deploymentSha).toBe('abcdef1234567');
    expect(config.schemaMigrations).toBe(16);
    expect(config.skillVersion).toBe('kfactory-planning@2');
    expect(config.skillVersionNumber).toBe(2);
    expect(config.reportDir).toBe(dir);

    expect(() => loadSmokeConfig(baseEnv({ KFACTORY_M0_TOKEN_A: undefined }))).toThrow(
      SmokeConfigError
    );
    expect(() => loadSmokeConfig(baseEnv({ KFACTORY_M0_TOKEN_A: undefined }))).toThrow(
      /KFACTORY_M0_TOKEN_A/
    );
    expect(() => loadSmokeConfig(baseEnv({ KFACTORY_M0_BASE_URL: 'http://app.kilo.ai' }))).toThrow(
      /https/
    );
    expect(() =>
      loadSmokeConfig(baseEnv({ KFACTORY_M0_BASE_URL: 'https://user:pass@app.kilo.ai' }))
    ).toThrow(/credentials/);
    expect(() =>
      loadSmokeConfig(baseEnv({ KFACTORY_M0_BASE_URL: 'https://app.kilo.ai/?token=secret' }))
    ).toThrow(/query/);
    expect(() =>
      loadSmokeConfig(
        baseEnv({
          KFACTORY_M0_ORG_Y_ID: '11111111-1111-4111-8111-111111111111',
        })
      )
    ).toThrow(/must differ/);
    expect(() =>
      loadSmokeConfig(baseEnv({ KFACTORY_M0_CONNECT_PROFILE_ID: 'not-a-uuid' }))
    ).toThrow(/CONNECT_PROFILE_ID/);
    expect(() => loadSmokeConfig(baseEnv({ KFACTORY_M0_TOKEN_A: 'has space' }))).toThrow(
      /whitespace/
    );
    const loopback = loadSmokeConfig(baseEnv({ KFACTORY_M0_BASE_URL: 'http://127.0.0.1:4123' }));
    expect(loopback.baseUrl).toBe('http://127.0.0.1:4123');
  });

  it('redacts tokens, bearer values, credential URLs and query secrets recursively', () => {
    const redactor = createRedactor([TOKEN_A, FRESH_TOKEN]);
    const sanitized = sanitizeEvidence(
      {
        token: TOKEN_A,
        fresh: FRESH_TOKEN,
        header: `Bearer ${TOKEN_B}`,
        url: 'https://user:pass@app.kilo.ai/x?token=abc&keep=1',
        nested: [`cookie: session=secret-value; other=1`, { apiKey: TOKEN_A }],
      },
      redactor
    );
    const text = JSON.stringify(sanitized);
    expect(text).not.toContain(TOKEN_A);
    expect(text).not.toContain(FRESH_TOKEN);
    expect(text).not.toContain(TOKEN_B);
    expect(text).not.toContain('user:pass');
    expect(text).not.toContain('session=secret-value');
    expect(text).toContain('[redacted]');
    expect(text).toContain('keep=1');
    expect(redactor('plain text')).toBe('plain text');
  });

  it('records scope headers, retries, error codes and byte comparisons deterministically', async () => {
    const headersSeen: Array<{ headers: Record<string, string>; body?: string; url: string }> = [];
    const attempts = new Map<string, number>();
    const fakeFetch: SmokeFetch = async (url, init) => {
      headersSeen.push({ headers: init.headers, body: init.body, url });
      const attempt = (attempts.get(url) ?? 0) + 1;
      attempts.set(url, attempt);
      if (url.includes('/retry-once') && attempt === 1) {
        return new Response('unavailable', { status: 503 });
      }
      if (url.includes('/stale')) {
        return new Response(JSON.stringify({ error: 'stale_version' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/expected-unavailable')) {
        return new Response('', { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const metrics = { retries: 0 };
    const orgClient = createSmokeClient({
      baseUrl: 'https://app.kilo.ai',
      token: TOKEN_A,
      actorKey: 'a',
      scope: { kind: 'organization', organizationId: '11111111-1111-4111-8111-111111111111' },
      fetchImpl: fakeFetch,
      metrics,
      retryDelayMs: 0,
    });
    await orgClient.request('/api/kfactory/tasks', {
      method: 'POST',
      body: { prompt: 'x' },
      idempotencyKey: 'key-1',
      expectedStatus: 200,
    });
    expect(headersSeen[0]?.headers['X-KiloCode-OrganizationId']).toBe(
      '11111111-1111-4111-8111-111111111111'
    );
    expect(headersSeen[0]?.headers.authorization).toBe(`Bearer ${TOKEN_A}`);
    expect(headersSeen[0]?.headers['idempotency-key']).toBe('key-1');
    expect(headersSeen[0]?.headers['content-type']).toBe('application/json');
    expect(headersSeen[0]?.body).toBe(JSON.stringify({ prompt: 'x' }));

    const personalClient = createSmokeClient({
      baseUrl: 'https://app.kilo.ai',
      token: TOKEN_B,
      actorKey: 'b',
      scope: { kind: 'personal' },
      fetchImpl: fakeFetch,
      metrics,
      retryDelayMs: 0,
    });
    await personalClient.request('/api/kfactory/tasks/retry-once', {
      headers: { 'x-kiloCode-organizationid': 'spoofed' },
    });
    expect(headersSeen[1]?.headers['X-KiloCode-OrganizationId']).toBeUndefined();
    expect(headersSeen[1]?.headers['x-kiloCode-organizationid']).toBeUndefined();
    expect(metrics.retries).toBe(1);
    expect(personalClient.getRequests()[0]?.scopeHeader).toBe('omitted');
    expect(orgClient.getRequests()[0]?.scopeHeader).toBe('sent');

    const retryResponse = await personalClient.request<{ ok: boolean }>('/api/kfactory/retry-once');
    expect(retryResponse.retries).toBe(1);
    await expect(
      personalClient.request('/api/kfactory/stale', { expectedStatus: 200 })
    ).rejects.toMatchObject({ status: 409, code: 'stale_version' });
    try {
      await personalClient.request('/api/kfactory/stale', { expectedStatus: 200 });
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(SmokeHttpError);
      expect((error as SmokeHttpError).message).toBe('HTTP 409 (stale_version)');
    }
    const expectedUnavailable = await personalClient.request('/api/kfactory/expected-unavailable', {
      expectedStatus: 503,
      responseType: 'text',
    });
    expect(expectedUnavailable.status).toBe(503);
    expect(expectedUnavailable.retries).toBe(0);

    await orgClient.requestRaw('/api/kfactory/tasks', {
      headers: { 'X-KiloCode-OrganizationId': 'malformed', authorization: 'Bearer custom' },
    });
    expect(headersSeen.at(-1)?.headers.authorization).toBe('Bearer custom');
    expect(orgClient.getRequests().at(-1)?.scopeHeader).toBe('sent');

    await personalClient.request('/api/kfactory/tasks/anonymous', { omitAuthorization: true });
    expect(headersSeen.at(-1)?.headers.authorization).toBeUndefined();
    await personalClient.request('/api/kfactory/tasks/custom-authorization', {
      headers: { Authorization: 'Bearer custom-upper' },
    });
    expect(headersSeen.at(-1)?.headers.authorization).toBeUndefined();
    expect(headersSeen.at(-1)?.headers.Authorization).toBe('Bearer custom-upper');

    expect(compareSmokeContent('héllo', 'héllo').matched).toBe(true);
    const mismatch = compareSmokeContent('héllo', 'hello');
    expect(mismatch.matched).toBe(false);
    expect(mismatch.expectedBytes).toBeGreaterThan(mismatch.actualBytes);
    expect(compareSmokeContent(Buffer.from('abc'), 'abc').matched).toBe(true);
    expect(smokeIdempotencyKey('prefix')).toMatch(/^prefix-[0-9a-f-]{36}$/);
  });

  it('records case outcomes, retry deltas, sanitized failures and phase merges', async () => {
    const config = loadSmokeConfig(baseEnv(), { requireTokens: true, cwd: process.cwd() });
    const manifest = createSmokeManifest(config);
    const reportDir = mkdtempSync(path.join(os.tmpdir(), 'kfactory-m0-report-'));
    const runner = createSmokeRunner({
      phase: 'api',
      manifest,
      reportDir,
      redactor: createRedactor([TOKEN_A]),
      metrics: { retries: 0 },
    });
    const passed = await runner.runCase(
      { id: 'unit.pass', area: 'unit', title: 'passing case', expected: 'passes' },
      async () => {
        runner.metrics.retries += 2;
        return { value: 42, actual: 'passed with retries', details: { ok: true } };
      }
    );
    expect(passed).toBe(42);
    await expect(
      runner.runCase(
        { id: 'unit.fail', area: 'unit', title: 'failing case', expected: 'fails' },
        async () => {
          throw new Error(`boom ${TOKEN_A}`);
        }
      )
    ).rejects.toBeInstanceOf(SmokeFlowAbort);
    const independent = await runner.runIndependentCase(
      { id: 'unit.independent-fail', area: 'unit', title: 'independent', expected: 'fails' },
      async () => {
        throw new Error('independent failure');
      }
    );
    expect(independent.ok).toBe(false);
    const blocked = {
      id: 'unit.blocked',
      area: 'unit',
      title: 'blocked case',
      expected: 'records blocked',
    };
    runner.recordBlocked(blocked, 'operator step required');
    runner.recordSkipped(
      { id: 'unit.skipped', area: 'unit', title: 'skipped case', expected: 'not run' },
      'optional'
    );
    await expect(
      runner.runCase(
        { id: 'unit.pass', area: 'unit', title: 'duplicate', expected: 'rejected' },
        async () => ({ value: null, actual: 'x' })
      )
    ).rejects.toThrow(/Duplicate smoke case id/);

    const failCase = runner.cases.find(item => item.id === 'unit.fail');
    expect(failCase?.outcome).toBe('failed');
    expect(failCase?.failureEvidence).toContain('[redacted]');
    expect(failCase?.failureEvidence).not.toContain(TOKEN_A);
    expect(runner.cases.find(item => item.id === 'unit.pass')?.retries).toBe(2);

    const state = createSmokeState('api', manifest);
    const merged = mergePhaseRun(state, {
      phase: 'api',
      cases: runner.cases,
      cleanup: [
        { workspaceKey: 'a-personal', kind: 'task', id: 'task-1', label: 'task' },
        { workspaceKey: 'a-personal', kind: 'task', id: 'task-1', label: 'task' },
      ],
      operatorActions: ['operator checked'],
      operatorFollowUps: [
        {
          id: 'follow-1',
          description: 'do step',
          verifyCommand: 'verify --operator-step revoked-a',
        },
        { id: 'follow-1', description: 'duplicate', verifyCommand: 'ignored' },
      ],
    });
    expect(merged.cleanup).toHaveLength(1);
    expect(merged.operatorFollowUps).toHaveLength(1);
    expect(merged.phases.api?.outcome).toBe('failed');

    const manualCase: SmokeCaseResult = {
      id: 'unit.failed',
      phase: 'api',
      area: 'unit',
      title: 'failed',
      expected: 'x',
      actual: 'failed',
      outcome: 'failed',
      retries: 1,
      failureEvidence: 'x',
      details: null,
    };
    expect(merged.cases.find(item => item.id === 'unit.failed')).toBeUndefined();
    expect(
      mergePhaseRun(merged, {
        phase: 'verify',
        cases: [
          {
            ...manualCase,
            id: 'verify.case',
            phase: 'verify',
            outcome: 'passed',
            failureEvidence: null,
            actual: 'passed',
          },
        ],
        cleanup: [],
        operatorActions: [],
        operatorFollowUps: [],
      }).cases.filter(item => item.phase === 'api')
    ).toHaveLength(runner.cases.length);

    const verifyState = mergePhaseRun(merged, {
      phase: 'verify',
      cases: [
        {
          ...manualCase,
          id: 'verify.tasks',
          phase: 'verify',
          outcome: 'failed',
          failureEvidence: 'failed',
          actual: 'failed',
        },
      ],
      cleanup: [],
      operatorActions: [],
      operatorFollowUps: [],
    });
    const mergedVerify = mergePhaseRun(verifyState, {
      phase: 'verify',
      cases: [
        {
          ...manualCase,
          id: 'verify.membership-removed-b',
          phase: 'verify',
          outcome: 'passed',
          failureEvidence: null,
          actual: 'passed',
        },
      ],
      cleanup: [],
      operatorActions: [],
      operatorFollowUps: [],
    });
    expect(mergedVerify.cases.filter(item => item.id === 'verify.tasks')).toHaveLength(1);
    expect(
      mergedVerify.cases.filter(item => item.id === 'verify.membership-removed-b')
    ).toHaveLength(1);
    expect(mergedVerify.phases.verify?.outcome).toBe('failed');

    saveSmokeState(reportDir, merged);
    const loaded = loadSmokeState(reportDir);
    expect(loaded?.runId).toBe(manifest.runId);
    expect(loaded?.cases.length).toBe(runner.cases.length);
  });

  it('writes sanitized evidence and markdown without manifest content or credentials', () => {
    const config = loadSmokeConfig(
      baseEnv({
        KFACTORY_M0_DEPLOYMENT_SHA: 'abcdef1234567',
        KFACTORY_M0_SCHEMA_MIGRATIONS: '16',
      }),
      { requireTokens: true, cwd: process.cwd() }
    );
    const manifest = createSmokeManifest(config, {
      runId: '12345678-1234-4234-8234-123456789012',
      now: new Date('2026-12-28T00:00:00.000Z'),
    });
    manifest.workspaces['a-personal'] = {
      workspaceKey: 'a-personal',
      scope: { kind: 'personal' },
      viewerPath: '/kfactory',
      configurations: [],
      tasks: [sampleTaskManifest('a-personal')],
      deniedTaskIds: [],
      deniedConfigurationIds: [],
    };
    const base = createSmokeState('api', manifest);
    const caseResult: SmokeCaseResult = {
      id: 'api.sample',
      phase: 'api',
      area: 'sample',
      title: 'Sample case',
      expected: 'expected summary',
      actual: `actual ${TOKEN_A} summary`,
      outcome: 'passed',
      retries: 1,
      failureEvidence: null,
      details: { token: TOKEN_A, nested: [TOKEN_B] },
    };
    const state = mergePhaseRun(base, {
      phase: 'api',
      cases: [caseResult],
      cleanup: [{ workspaceKey: 'a-personal', kind: 'task', id: 'id-1', label: 'label' }],
      operatorActions: [`operator used ${TOKEN_A}`],
      operatorFollowUps: [
        {
          id: 'membership-removed-b',
          description: 'remove B from X',
          verifyCommand: 'verify --operator-step membership-removed-b',
        },
      ],
    });
    const redactor = createRedactor([TOKEN_A, TOKEN_B]);
    const evidence = buildSmokeEvidence(state, { redactor });
    const evidenceJson = JSON.stringify(evidence);
    expect(evidenceJson).not.toContain(TOKEN_A);
    expect(evidenceJson).not.toContain(TOKEN_B);
    expect(evidenceJson).not.toContain('PRIVATE_PROMPT_TEXT');
    expect(evidenceJson).toContain('[redacted]');
    expect(evidence.counts).toMatchObject({ total: 1, passed: 1, failed: 0 });
    expect(evidence.versions).toMatchObject({
      deploymentSha: 'abcdef1234567',
      schemaMigrations: 16,
      skillVersion: 'kfactory-planning@2',
    });
    const markdown = renderSmokeEvidenceMarkdown(evidence);
    expect(markdown).toContain('KFactory M0 smoke evidence');
    expect(markdown).not.toContain(TOKEN_A);
    expect(markdown).not.toContain('PRIVATE_PROMPT_TEXT');

    const reportDir = mkdtempSync(path.join(os.tmpdir(), 'kfactory-m0-evidence-'));
    const report = writeSmokeReport(reportDir, state, { redactor });
    expect(JSON.parse(readFileSync(report.jsonPath, 'utf8'))).toMatchObject({
      runId: manifest.runId,
    });
    expect(readFileSync(report.markdownPath, 'utf8')).toContain('api.sample');
  });

  it('bounds task listing when nextCursor is missing or never clears', async () => {
    let calls = 0;
    const missingCursorFetch: SmokeFetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ tasks: [{ id: 't1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const missingClient = createSmokeClient({
      baseUrl: 'https://app.kilo.ai',
      token: TOKEN_A,
      actorKey: 'a',
      scope: { kind: 'personal' },
      fetchImpl: missingCursorFetch,
      retryDelayMs: 0,
    });
    expect(await listAllTasks(missingClient)).toHaveLength(1);
    expect(calls).toBe(1);

    calls = 0;
    const loopingFetch: SmokeFetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ tasks: [{ id: `t${calls}` }], nextCursor: 'again' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const loopingClient = createSmokeClient({
      baseUrl: 'https://app.kilo.ai',
      token: TOKEN_A,
      actorKey: 'a',
      scope: { kind: 'personal' },
      fetchImpl: loopingFetch,
      retryDelayMs: 0,
    });
    await expect(listAllTasks(loopingClient)).rejects.toThrow(/exceeded 50 pages/);
    expect(calls).toBe(50);

    calls = 0;
    let pagesSeen = 0;
    await expect(
      paginateTaskList<{ id: string }>(loopingClient, page => {
        pagesSeen += page.tasks.length;
      })
    ).rejects.toThrow(/exceeded 50 pages/);
    expect(pagesSeen).toBe(50);
    expect(calls).toBe(50);
  });

  it('fails journal reads when nextCursor never clears', async () => {
    let calls = 0;
    const loopingJournalFetch: SmokeFetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ entries: [{ id: `j${calls}` }], nextCursor: 'again' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const loopingClient = createSmokeClient({
      baseUrl: 'https://app.kilo.ai',
      token: TOKEN_A,
      actorKey: 'a',
      scope: { kind: 'personal' },
      fetchImpl: loopingJournalFetch,
      retryDelayMs: 0,
    });

    await expect(readTaskJournal(loopingClient, 'task-1')).rejects.toThrow(/exceeded 50 pages/);
    expect(calls).toBe(50);

    calls = 0;
    await expect(readConfigurationJournal(loopingClient, 'config-1')).rejects.toThrow(
      /exceeded 50 pages/
    );
    expect(calls).toBe(50);
  });

  it('builds the local-AI session environment from an explicit allowlist', () => {
    const config = loadSmokeConfig(baseEnv(), { requireTokens: true, cwd: process.cwd() });
    const env = buildLocalAiSessionEnv(config, TOKEN_A, {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      TMPDIR: '/tmp',
      POSTGRES_URL: 'postgres://secret',
      GITHUB_TOKEN: 'secret-token',
      KFACTORY_ORGANIZATION_ID: '22222222-2222-4222-8222-222222222222',
      KFACTORY_M0_TOKEN_A: TOKEN_B,
      KFACTORY_BASE_URL: 'https://spoofed.example',
      KFACTORY_TOKEN: TOKEN_B,
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      TMPDIR: '/tmp',
      KFACTORY_BASE_URL: config.baseUrl,
      KFACTORY_TOKEN: TOKEN_A,
    });
  });

  it('surfaces unexpected runner failures during local-ai prepare', async () => {
    const reportDir = mkdtempSync(path.join(os.tmpdir(), 'kfactory-m0-script-'));
    const envKeys = [
      'KFACTORY_M0_BASE_URL',
      'KFACTORY_M0_ORG_X_ID',
      'KFACTORY_M0_ORG_Y_ID',
      'KFACTORY_M0_TOKEN_A',
      'KFACTORY_M0_TOKEN_B',
      'KFACTORY_M0_TOKEN_UNGRANTED',
      'KFACTORY_M0_REPORT_DIR',
    ];
    const previousEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
    const previousArgv = process.argv;
    const previousExitCode = process.exitCode;
    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      Object.assign(
        process.env,
        baseEnv({
          KFACTORY_M0_REPORT_DIR: reportDir,
        })
      );
      process.argv = ['node', 'kfactory-m0-smoke.ts', 'local-ai', 'prepare'];
      process.exitCode = undefined;
      await jest.isolateModulesAsync(async () => {
        try {
          jest.doMock('@/lib/kfactory/m0-smoke/runner', () => {
            const actual = jest.requireActual('@/lib/kfactory/m0-smoke/runner') as {
              createSmokeRunner: typeof createSmokeRunner;
              [key: string]: unknown;
            };
            return {
              ...actual,
              createSmokeRunner: (options: Parameters<typeof actual.createSmokeRunner>[0]) => {
                const runner = actual.createSmokeRunner(options);
                runner.runCase = async () => {
                  throw new Error('runner bookkeeping failed');
                };
                return runner;
              },
            };
          });
          await import('@/scripts/kfactory-m0-smoke');
        } finally {
          jest.dontMock('@/lib/kfactory/m0-smoke/runner');
        }
      });
      for (let attempt = 0; attempt < 400 && process.exitCode === undefined; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(process.exitCode).toBe(1);
      expect(stderrSpy.mock.calls.map(call => String(call[0])).join('')).toContain(
        'runner bookkeeping failed'
      );
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      process.argv = previousArgv;
      process.exitCode = previousExitCode;
      for (const key of envKeys) {
        const value = previousEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
