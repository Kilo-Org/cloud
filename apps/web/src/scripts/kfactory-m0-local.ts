import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadSmokeConfig } from '../lib/kfactory/m0-smoke/config';
import { runApiSmoke } from '../lib/kfactory/m0-smoke/api-flow';
import { LocalEnvironment } from '../lib/kfactory/m0-smoke/local/local-environment';
import { LocalIdentities } from '../lib/kfactory/m0-smoke/local/local-identities';
import { startRecordingProxy } from '../lib/kfactory/m0-smoke/local/local-recorder';
import { runLocalPreAgentFlow } from '../lib/kfactory/m0-smoke/local/local-pre-agent-flow';
import { runLocalFailureFlow } from '../lib/kfactory/m0-smoke/local/local-failure-flow';
import {
  prepareAgentConfigs,
  recordRestartPersistenceCase,
  runLocalAgentInitialFlow,
  runLocalAgentRestartRecovery,
} from '../lib/kfactory/m0-smoke/local/local-agent';
import type { LocalFlowContext } from '../lib/kfactory/m0-smoke/local/local-context';
import { assertLocalOnlyTargets } from '../lib/kfactory/m0-smoke/local/local-targets';
import { captureXtermWindowPng } from '../lib/kfactory/m0-smoke/local/local-screenshot';
import { parseAgentScopes } from '../lib/kfactory/m0-smoke/local/local-agent-session';
import {
  createConfigRedactor,
  createSmokeManifest,
  createSmokeState,
  mergePhaseRun,
  saveSmokeState,
  writeSmokeReport,
} from '../lib/kfactory/m0-smoke/report';
import { createSmokeRunner } from '../lib/kfactory/m0-smoke/runner';
import type { SmokeCasePhase, SmokeRunState } from '../lib/kfactory/m0-smoke/types';

type CliOptions = {
  guardCheck: boolean;
  skipApi: boolean;
  skipLocal: boolean;
  skipAgents: boolean;
  skipFailure: boolean;
  keepEnvironment: boolean;
  evidenceDir: string | null;
  image: string | null;
};

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    guardCheck: false,
    skipApi: false,
    skipLocal: false,
    skipAgents: false,
    skipFailure: false,
    keepEnvironment: false,
    evidenceDir: null,
    image: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;
    if (arg === '--guard-check') options.guardCheck = true;
    else if (arg === '--skip-api') options.skipApi = true;
    else if (arg === '--skip-local') options.skipLocal = true;
    else if (arg === '--skip-agents') options.skipAgents = true;
    else if (arg === '--skip-failure') options.skipFailure = true;
    else if (arg === '--keep-environment') options.keepEnvironment = true;
    else if (arg === '--evidence-dir') options.evidenceDir = argv[++index] ?? null;
    else if (arg === '--image') options.image = argv[++index] ?? null;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function collectToolVersions(repoRoot: string): Record<string, unknown> {
  type PackageManifest = {
    packageManager?: string;
    dependencies?: Record<string, string>;
  };
  const readJson = (relative: string): PackageManifest =>
    JSON.parse(readFileSync(path.join(repoRoot, relative), 'utf8')) as PackageManifest;
  const webPackage = readJson('apps/web/package.json');
  const rootPackage = readJson('package.json');
  const cloudMigrations = readdirSync(path.join(repoRoot, 'packages/db/src/migrations'))
    .filter(name => name.endsWith('.sql'))
    .sort();
  const factoryMigrations = readdirSync(path.join(repoRoot, 'apps/web/src/lib/kfactory/migrations'))
    .filter(name => name.endsWith('.sql'))
    .sort();
  let kiloVersion = 'unknown';
  try {
    kiloVersion = execFileSync(process.env.KFACTORY_M0_KILO_BIN?.trim() || 'kilo', ['--version'], {
      encoding: 'utf8',
    }).trim();
  } catch {
    kiloVersion = 'unavailable';
  }
  return {
    hostNode: process.version,
    pnpm: rootPackage.packageManager ?? 'unknown',
    kiloCli: kiloVersion,
    next: webPackage.dependencies?.next ?? 'unknown',
    vercelBlob: webPackage.dependencies?.['@vercel/blob'] ?? 'unknown',
    drizzleOrm: webPackage.dependencies?.['drizzle-orm'] ?? 'unknown',
    pgImage: 'pgvector/pgvector:pg18',
    appImageBase: 'node:24.24.0-bookworm',
    appImagePnpm: '11.1.2',
    skill: 'kfactory-planning@2',
    cloudMigrations: { count: cloudMigrations.length, latest: cloudMigrations.at(-1) ?? null },
    factoryMigrations: {
      count: factoryMigrations.length,
      latest: factoryMigrations.at(-1) ?? null,
    },
  };
}

function findRepoRoot(start: string): string {
  let current = path.resolve(start);
  for (let depth = 0; depth < 8; depth += 1) {
    const manifest = path.join(current, 'package.json');
    let parsed: { name?: string } | null = null;
    try {
      parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string };
    } catch {
      parsed = null;
    }
    if (parsed?.name === 'kilocode-monorepo') return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('Unable to locate repository root');
}

function gitSha(repoRoot: string): string {
  const result = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return result.trim();
}

function parseTargetEnv(env: NodeJS.ProcessEnv): { apiBaseUrl: string; blobUrl: string } {
  return assertLocalOnlyTargets(
    {
      apiBaseUrl: env.KFACTORY_M0_LOCAL_API_URL ?? env.KFACTORY_M0_BASE_URL ?? 'http://127.0.0.1:1',
      blobUrl: env.KFACTORY_M0_LOCAL_BLOB_URL ?? env.KFACTORY_M0_BLOB_URL ?? 'http://127.0.0.1:2',
    },
    env
  );
}

type PhaseOutcome = { state: SmokeRunState; durationMs: number; failed: boolean };

function assertCleanup(condition: boolean): void {
  if (!condition) throw new Error('local cleanup verification failed');
}

function mergeIntoState(
  state: SmokeRunState,
  phase: SmokeCasePhase,
  runner: ReturnType<typeof createSmokeRunner>
): PhaseOutcome {
  const merged = mergePhaseRun(state, {
    phase,
    cases: runner.cases,
    cleanup: runner.cleanup,
    operatorActions: runner.operatorActions,
    operatorFollowUps: runner.operatorFollowUps,
  });
  return {
    state: merged,
    durationMs: 0,
    failed: runner.cases.some(item => item.outcome === 'failed'),
  };
}

async function recordPhaseFailure(
  runner: ReturnType<typeof createSmokeRunner>,
  phase: string,
  error: unknown
): Promise<void> {
  const failure = error instanceof Error ? error : new Error(String(error));
  await runner.runIndependentCase(
    {
      id: `${phase}.phase.error`,
      area: 'phase',
      title: `${phase} phase completed without an uncaught exception`,
      expected: `the ${phase} phase completes and records all selected cases`,
    },
    async () => {
      throw failure;
    }
  );
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const repoRoot = findRepoRoot(process.cwd());
  const targets = parseTargetEnv(process.env);
  if (options.guardCheck) {
    process.stdout.write(
      `${JSON.stringify({ event: 'local_only_guard_ok', targets, checkedAt: new Date().toISOString() })}\n`
    );
    return;
  }
  const agentScopes = parseAgentScopes(process.env.KFACTORY_M0_AGENT_SCOPES);
  const sha = gitSha(repoRoot);
  const runStartedAt = new Date().toISOString();
  const toolVersions = collectToolVersions(repoRoot);
  const env = new LocalEnvironment({
    repoRoot,
    sha,
    image: options.image ?? undefined,
    evidenceDir: options.evidenceDir ?? undefined,
    log: message => {
      process.stdout.write(`[local] ${message}\n`);
    },
  });
  const logLines: string[] = [];
  const log = (message: string) => {
    const line = `[${new Date().toISOString()}] ${message}`;
    logLines.push(line);
    process.stdout.write(`${line}\n`);
  };
  let cleanedUp = false;
  let cleanupResult: Awaited<ReturnType<LocalEnvironment['cleanup']>> | null = null;
  const agentTempDir = '/tmp/kilo';
  const agentTempBefore = new Set(existsSync(agentTempDir) ? readdirSync(agentTempDir) : []);
  const screenshotTitle = process.env.KFACTORY_M0_SCREENSHOT_TITLE?.trim();
  const screenshots: Array<{ name: string; file: string; width: number; height: number }> = [];
  const clearScreen = (): void => {
    if (!screenshotTitle) return;
    process.stdout.write('\u001b[2J\u001b[H');
  };
  const checkpoint = async (name: string): Promise<void> => {
    if (!screenshotTitle) return;
    const outputPath = path.join(env.state.evidenceDir, 'screenshots', `${name}.png`);
    const captured = await captureXtermWindowPng({
      title: screenshotTitle,
      outputPath,
      pauseMs: Number(process.env.KFACTORY_M0_CHECKPOINT_PAUSE_MS ?? '300'),
    });
    screenshots.push({
      name,
      file: path.basename(captured.outputPath),
      width: captured.width,
      height: captured.height,
    });
    log(`screenshot ${path.basename(captured.outputPath)} ${captured.width}x${captured.height}`);
  };
  try {
    await env.start();
    assertLocalOnlyTargets(
      { apiBaseUrl: env.state.urls.baseUrl, blobUrl: env.state.urls.blobUrl },
      {}
    );
    log(`environment ready base=${env.state.urls.baseUrl} store=${env.state.storeId}`);
    log(
      `migrations cloud=${env.state.migrations.cloudCount} factory=${env.state.migrations.factoryCount} replayStable=${env.state.migrations.cloudReplayCount === env.state.migrations.cloudCount && env.state.migrations.factoryReplayCount === env.state.migrations.factoryCount}`
    );

    const identities = new LocalIdentities(env);
    const seeded = await identities.seed();
    log('seeded synthetic identities and organizations');

    const superadminCookie = await identities.signInBrowser(
      seeded.superadmin.email,
      seeded.superadmin.id
    );
    const grantA = await identities.setKFactoryAccess(superadminCookie, seeded.a.id, true);
    const grantB = await identities.setKFactoryAccess(superadminCookie, seeded.b.id, true);
    log(`granted KFactory access a=${grantA.changed} b=${grantB.changed}`);

    const tokenA = await identities.createDeviceCredential(seeded.a);
    const tokenB = await identities.createDeviceCredential(seeded.b);
    const tokenC = await identities.createDeviceCredential(seeded.c);
    const tokenAdmin = await identities.createDeviceCredential(seeded.admin);
    const tokenSuperadmin = await identities.createDeviceCredential(seeded.superadmin);
    log(
      'issued independent device-session credentials through the local device authorization flow'
    );

    const proxy = await startRecordingProxy({ port: 0, targetBaseUrl: env.state.urls.baseUrl });
    const reportDir = path.join(env.state.evidenceDir, 'report');
    mkdirSync(reportDir, { recursive: true });
    const config = loadSmokeConfig(
      {
        ...process.env,
        KFACTORY_M0_BASE_URL: env.state.urls.baseUrl,
        KFACTORY_M0_ORG_X_ID: seeded.organizations.x.id,
        KFACTORY_M0_ORG_Y_ID: seeded.organizations.y.id,
        KFACTORY_M0_TOKEN_A: tokenA.token,
        KFACTORY_M0_TOKEN_B: tokenB.token,
        KFACTORY_M0_TOKEN_UNGRANTED: tokenC.token,
        KFACTORY_M0_TOKEN_SUPERADMIN: tokenSuperadmin.token,
        KFACTORY_M0_CONNECT_PROFILE_ID: seeded.connectProfileId,
        KFACTORY_M0_DEPLOYMENT_SHA: sha,
        KFACTORY_M0_SCHEMA_MIGRATIONS: String(env.state.migrations.factoryCount),
        KFACTORY_M0_REPORT_DIR: reportDir,
      },
      { requireTokens: true, cwd: repoRoot }
    );
    const manifest = createSmokeManifest(config, { runId: env.state.runTag });
    let state = createSmokeState('api', manifest);
    const metrics = { retries: 0 };
    const redactor = createConfigRedactor(config);
    const startedAt = Date.now();
    const apiRunner = createSmokeRunner({
      phase: 'api',
      manifest,
      reportDir,
      redactor,
      metrics,
    });
    if (!options.skipApi) {
      try {
        await runApiSmoke({ config, runner: apiRunner });
      } catch (error) {
        log(`api phase stopped: ${error instanceof Error ? error.message : String(error)}`);
        await recordPhaseFailure(apiRunner, 'api', error);
        const webTail = await env.webLogs(80).catch(() => '');
        log(`web logs tail:\n${webTail}`);
      }
      state = mergeIntoState(state, 'api', apiRunner).state;
      saveSmokeState(reportDir, state);
      const passed = apiRunner.cases.filter(item => item.outcome === 'passed').length;
      const failed = apiRunner.cases.filter(item => item.outcome === 'failed').length;
      log(
        `api phase cases passed=${passed} failed=${failed} total=${apiRunner.cases.length} in ${Date.now() - startedAt}ms`
      );
      log(`web state after api phase: ${await env.webState().catch(() => 'unknown')}`);
    } else {
      log('api phase skipped by flag');
    }

    const localRunner = createSmokeRunner({
      phase: 'local',
      manifest,
      reportDir,
      redactor,
      metrics,
    });
    const localContext: LocalFlowContext = {
      env,
      identities,
      runner: localRunner,
      manifest,
      tokens: {
        a: tokenA,
        b: tokenB,
        c: tokenC,
        admin: tokenAdmin,
        superadmin: tokenSuperadmin,
        d: null,
      },
      superadminCookie,
      proxy,
      checkpoint,
      clearScreen,
    };
    if (!options.skipLocal) {
      const localStartedAt = Date.now();
      try {
        await runLocalPreAgentFlow(localContext);
      } catch (error) {
        log(`local phase stopped: ${error instanceof Error ? error.message : String(error)}`);
        await recordPhaseFailure(localRunner, 'local', error);
        log(`web state: ${await env.webState().catch(() => 'unknown')}`);
        const webTail = await env.webLogs(80).catch(() => '');
        log(`web logs tail:\n${webTail}`);
      }
      state = mergeIntoState(state, 'local', localRunner).state;
      saveSmokeState(reportDir, state);
      for (const item of localRunner.cases.filter(entry => entry.outcome !== 'passed')) {
        log(`local case ${item.id} ${item.outcome}: ${item.failureEvidence ?? item.actual ?? ''}`);
      }
      const localPassed = localRunner.cases.filter(item => item.outcome === 'passed').length;
      const localFailed = localRunner.cases.filter(item => item.outcome === 'failed').length;
      log(
        `local phase cases passed=${localPassed} failed=${localFailed} total=${localRunner.cases.length} in ${Date.now() - localStartedAt}ms`
      );
      if (localFailed > 0) {
        log(`web state after local phase: ${await env.webState().catch(() => 'unknown')}`);
        const webTail = await env.webLogs(120).catch(() => '');
        log(`web logs tail:\n${webTail}`);
      }
    } else {
      log('local phase skipped by flag');
    }
    let agentState: Awaited<ReturnType<typeof prepareAgentConfigs>> | undefined;
    if (!options.skipAgents) {
      const agentRunner = createSmokeRunner({
        phase: 'local-ai',
        manifest,
        reportDir,
        redactor,
        metrics,
      });
      const agentContext: LocalFlowContext = {
        env,
        identities,
        runner: agentRunner,
        manifest,
        tokens: localContext.tokens,
        superadminCookie,
        proxy,
        sentinels: localContext.sentinels,
        revocation: localContext.revocation,
        checkpoint,
        clearScreen,
      };
      const scopeFilter = agentScopes;
      const agentStartedAt = Date.now();
      try {
        agentState = await prepareAgentConfigs(agentContext);
        await runLocalAgentInitialFlow(agentContext, agentState, scopeFilter);
        log('restarting local Blob substitute and Next.js application for persistence recovery');
        await env.restartStorage();
        await env.restartWeb();
        await recordRestartPersistenceCase(agentContext, agentState, scopeFilter);
        await runLocalAgentRestartRecovery(agentContext, agentState, scopeFilter);
      } catch (error) {
        log(`agent phase stopped: ${error instanceof Error ? error.message : String(error)}`);
        await recordPhaseFailure(agentRunner, 'local-ai', error);
        log(`web state after agent failure: ${await env.webState().catch(() => 'unknown')}`);
        const webTail = await env.webLogs(80).catch(() => '');
        log(`web logs tail:\n${webTail}`);
      }
      state = mergeIntoState(state, 'local-ai', agentRunner).state;
      saveSmokeState(reportDir, state);
      for (const item of agentRunner.cases.filter(entry => entry.outcome !== 'passed')) {
        log(`agent case ${item.id} ${item.outcome}: ${item.failureEvidence ?? item.actual ?? ''}`);
      }
      const agentPassed = agentRunner.cases.filter(item => item.outcome === 'passed').length;
      const agentFailed = agentRunner.cases.filter(item => item.outcome === 'failed').length;
      log(
        `agent phase cases passed=${agentPassed} failed=${agentFailed} total=${agentRunner.cases.length} in ${Date.now() - agentStartedAt}ms`
      );
    } else {
      log('agent phase skipped by flag');
    }
    const failureRunner = createSmokeRunner({
      phase: 'local',
      manifest,
      reportDir,
      redactor,
      metrics,
    });
    const failureContext: LocalFlowContext = {
      env,
      identities,
      runner: failureRunner,
      manifest,
      tokens: localContext.tokens,
      superadminCookie,
      proxy,
      sentinels: localContext.sentinels,
      revocation: localContext.revocation,
      checkpoint,
      clearScreen,
    };
    const failureStartedAt = Date.now();
    if (!options.skipFailure) {
      try {
        await runLocalFailureFlow(failureContext, agentState);
      } catch (error) {
        log(`failure phase stopped: ${error instanceof Error ? error.message : String(error)}`);
        await recordPhaseFailure(failureRunner, 'failure', error);
        log(`web state after failure phase: ${await env.webState().catch(() => 'unknown')}`);
        const webTail = await env.webLogs(100).catch(() => '');
        log(`web logs tail:\n${webTail}`);
      }
    }
    state = mergeIntoState(state, 'local', failureRunner).state;
    saveSmokeState(reportDir, state);
    for (const item of failureRunner.cases.filter(entry => entry.outcome !== 'passed')) {
      log(`failure case ${item.id} ${item.outcome}: ${item.failureEvidence ?? item.actual ?? ''}`);
    }
    const failurePassed = failureRunner.cases.filter(item => item.outcome === 'passed').length;
    const failureFailed = failureRunner.cases.filter(item => item.outcome === 'failed').length;
    log(
      `failure phase cases passed=${failurePassed} failed=${failureFailed} total=${failureRunner.cases.length} in ${Date.now() - failureStartedAt}ms`
    );
    await proxy.close();

    if (options.keepEnvironment) {
      log(`keeping environment ${env.state.runTag} at ${env.state.urls.baseUrl}`);
    } else {
      cleanupResult = await env.cleanup();
      cleanedUp = true;
      if (existsSync(agentTempDir)) {
        for (const entry of readdirSync(agentTempDir)) {
          if (!agentTempBefore.has(entry)) {
            rmSync(path.join(agentTempDir, entry), { recursive: true, force: true });
          }
        }
      }
      log(
        `cleanup removed containers=${cleanupResult.removedContainers.join(',')} volume=${cleanupResult.removedVolume ?? 'none'} remaining=${cleanupResult.remainingContainers.length} remainingVolume=${cleanupResult.remainingVolume ?? 'none'}`
      );
    }

    if (cleanupResult) {
      const cleanupRunner = createSmokeRunner({
        phase: 'local',
        manifest,
        reportDir,
        redactor,
        metrics,
      });
      const cleanup = cleanupResult;
      const cleanupCase = await cleanupRunner.runIndependentCase(
        {
          id: 'local.cleanup.verification',
          area: 'cleanup',
          title:
            'Verify only this run synthetic local resources were removed and sanitized evidence retained',
          expected:
            'all three local run containers and the PostgreSQL volume are removed, no Docker errors occurred, the disposable run directory is removed, and only sanitized evidence remains',
        },
        async () => {
          assertCleanup(
            cleanup.errors.length === 0 &&
              cleanup.removedContainers.length === 3 &&
              cleanup.removedVolume === env.state.names.volume &&
              cleanup.remainingContainers.length === 0 &&
              cleanup.remainingVolume === null &&
              cleanup.runDirRemoved &&
              cleanup.evidenceDirPreserved
          );
          return {
            value: undefined,
            actual: `removed containers=${cleanup.removedContainers.join(',')} volume=${cleanup.removedVolume ?? 'none'}; remaining containers=${cleanup.remainingContainers.length} volume=${cleanup.remainingVolume ?? 'none'}; dockerErrors=${cleanup.errors.length}; runDirRemoved=${cleanup.runDirRemoved}; evidencePreserved=${cleanup.evidenceDirPreserved}`,
            details: {
              removedContainers: cleanup.removedContainers,
              removedVolume: cleanup.removedVolume,
              remainingContainers: cleanup.remainingContainers,
              remainingVolume: cleanup.remainingVolume,
              errors: cleanup.errors,
              runDirRemoved: cleanup.runDirRemoved,
              evidenceDirPreserved: cleanup.evidenceDirPreserved,
            },
          };
        }
      );
      state = mergeIntoState(state, 'local', cleanupRunner).state;
      saveSmokeState(reportDir, state);
      clearScreen();
      if (cleanupCase.ok) {
        process.stdout.write(
          `[case] local.cleanup.verification PASSED: synthetic containers, volume and run directory removed; sanitized evidence preserved\n`
        );
        process.stdout.write(
          `title: Verify only this run synthetic local resources were removed and sanitized evidence retained\n`
        );
        process.stdout.write(
          `expected: all three local run containers and the PostgreSQL volume are absent, the disposable run directory is removed, and only sanitized evidence remains\n`
        );
        await checkpoint('18b-cleanup-verification');
      } else {
        const failedCleanup = cleanupRunner.cases.find(
          item => item.id === 'local.cleanup.verification'
        );
        process.stdout.write(
          `[case] local.cleanup.verification FAILED: ${failedCleanup?.actual ?? failedCleanup?.failureEvidence ?? 'cleanup verification failed'}\n`
        );
      }
    }

    writeSmokeReport(reportDir, state, { redactor });
    const counts = {
      passed: state.cases.filter(item => item.outcome === 'passed').length,
      failed: state.cases.filter(item => item.outcome === 'failed').length,
      blocked: state.cases.filter(item => item.outcome === 'blocked').length,
      skipped: state.cases.filter(item => item.outcome === 'skipped').length,
      total: state.cases.length,
    };
    const areaCounts = new Map<string, { passed: number; failed: number; total: number }>();
    for (const item of state.cases) {
      const entry = areaCounts.get(item.area) ?? { passed: 0, failed: 0, total: 0 };
      entry.total += 1;
      if (item.outcome === 'passed') entry.passed += 1;
      if (item.outcome === 'failed') entry.failed += 1;
      areaCounts.set(item.area, entry);
    }
    clearScreen();
    log(
      `final validation summary: total=${counts.total} passed=${counts.passed} failed=${counts.failed} blocked=${counts.blocked} skipped=${counts.skipped}`
    );
    log(
      `area summary: ${[...areaCounts.entries()].map(([area, entry]) => `${area}=${entry.passed}/${entry.total}`).join(' ')}`
    );
    log(
      `migrations: cloud=${env.state.migrations.cloudCount} factory=${env.state.migrations.factoryCount} replayStable=${env.state.migrations.cloudReplayCount === env.state.migrations.cloudCount && env.state.migrations.factoryReplayCount === env.state.migrations.factoryCount}`
    );
    log(
      `versions: next=${String(toolVersions.next)} blob=${String(toolVersions.vercelBlob)} kilo-cli=${String(toolVersions.kiloCli)} skill=kfactory-planning@2`
    );
    log(
      `local environment run=${env.state.runTag} store=${env.state.storeId} cleanup=${cleanupResult ? 'removed' : 'kept'} screenshots=${screenshots.length}`
    );
    const safeState = state.cases.map(item => ({
      id: item.id,
      area: item.area,
      phase: item.phase,
      outcome: item.outcome,
      title: item.title,
      expected: item.expected,
      actual: item.actual ?? null,
      failureEvidence: item.failureEvidence ?? null,
      details: item.details ?? null,
    }));
    writeFileSync(
      path.join(env.state.evidenceDir, 'local-evidence.json'),
      `${JSON.stringify(
        {
          testedRevision: sha,
          runTag: env.state.runTag,
          startedAt: runStartedAt,
          environment: {
            apiPort: env.state.ports.web,
            blobPort: env.state.ports.blob,
            postgresPort: env.state.ports.postgres,
            storeId: env.state.storeId,
            migrations: env.state.migrations,
            localOnlyGuard: targets,
            toolVersions,
          },
          identities: {
            a: { id: seeded.a.id, email: seeded.a.email },
            b: { id: seeded.b.id, email: seeded.b.email },
            c: { id: seeded.c.id, email: seeded.c.email },
            admin: { id: seeded.admin.id, email: seeded.admin.email },
            superadmin: { id: seeded.superadmin.id, email: seeded.superadmin.email },
            d: { id: seeded.d.id, email: seeded.d.email },
            organizations: seeded.organizations,
          },
          counts,
          areaCounts: Object.fromEntries(areaCounts),
          cases: safeState,
          screenshots,
          cleanup: cleanupResult,
        },
        null,
        2
      )}\n`
    );
    writeFileSync(path.join(env.state.evidenceDir, 'local-run.log'), `${logLines.join('\n')}\n`);
    log(`report written report/evidence.md and local-evidence.json`);
    if (screenshotTitle) await checkpoint('19-final-test-summary');
    process.exitCode = counts.failed > 0 ? 1 : 0;
  } finally {
    if (!cleanedUp && !options.keepEnvironment) {
      await env.cleanup().catch(() => undefined);
    }
  }
}

void main().catch(error => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
  );
  process.exit(1);
});
