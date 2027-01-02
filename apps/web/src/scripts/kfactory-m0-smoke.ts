import {
  loadSmokeConfig,
  SmokeConfigError,
  type SmokeRedactor,
} from '@/lib/kfactory/m0-smoke/config';
import { runApiSmoke } from '@/lib/kfactory/m0-smoke/api-flow';
import type { SmokeRetryMetrics } from '@/lib/kfactory/m0-smoke/client';
import {
  createSmokeRunner,
  SmokeFlowAbort,
  type SmokeRunner,
} from '@/lib/kfactory/m0-smoke/runner';
import {
  loadLocalAiPlan,
  LOCAL_AI_PROMPT_FILES,
  prepareLocalAi,
  runLocalAi,
  verifyLocalAi,
} from '@/lib/kfactory/m0-smoke/local-ai';
import {
  createConfigRedactor,
  createSmokeManifest,
  createSmokeState,
  loadSmokeState,
  mergePhaseRun,
  readBrowserCases,
  saveSmokeState,
  writeSmokeReport,
} from '@/lib/kfactory/m0-smoke/report';
import type {
  SmokeCasePhase,
  SmokeCaseResult,
  SmokeConfig,
  SmokeRunState,
} from '@/lib/kfactory/m0-smoke/types';
import { runVerifySmoke, type VerifyOperatorStep } from '@/lib/kfactory/m0-smoke/verify-flow';

type Command = 'api' | 'verify' | 'report' | 'local-ai';

const USAGE = `Usage: pnpm --filter web kfactory:m0-smoke -- <command> [options]

Commands:
  api
      Run the full M0 matrix against KFACTORY_M0_BASE_URL and write state/evidence.
  verify [--operator-step membership-removed-b|revoked-a]
      Fresh-process readback or post-operator-step denial verification.
  local-ai prepare
      Create isolated local-AI workspace, published skill copy, prompts and configs.
  local-ai run
      Run real local AI sessions with the published skill and validate the persisted records.
  local-ai verify
      Independently verify persisted local-AI records without running sessions.
  report
      Rebuild sanitized evidence.json/evidence.md from the saved state and browser cases.

Environment:
  See docs/kfactory-operations.md "M0 Production proof".
`;

function parseArgs(argv: string[]): {
  command: Command;
  subcommand: string | null;
  operatorStep: VerifyOperatorStep | null;
  help: boolean;
} {
  const args = [...argv];
  while (args[0] === '--') args.shift();
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    return { command: 'report', subcommand: null, operatorStep: null, help: true };
  }
  const first = args.shift() ?? '';
  let command: Command;
  if (first === 'api' || first === 'verify' || first === 'report' || first === 'local-ai') {
    command = first;
  } else {
    throw new SmokeConfigError(`Unknown command. ${USAGE}`);
  }
  let subcommand: string | null = null;
  if (command === 'local-ai' && args.length > 0 && !args[0]?.startsWith('--')) {
    subcommand = args.shift() ?? null;
    if (subcommand !== 'prepare' && subcommand !== 'run' && subcommand !== 'verify') {
      throw new SmokeConfigError(`Unknown local-ai subcommand: ${subcommand}`);
    }
  }
  let operatorStep: VerifyOperatorStep | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--operator-step') {
      const value = args[index + 1];
      index += 1;
      if (value !== 'membership-removed-b' && value !== 'revoked-a') {
        throw new SmokeConfigError('--operator-step must be membership-removed-b or revoked-a');
      }
      operatorStep = value;
      continue;
    }
    if (arg?.startsWith('--')) {
      throw new SmokeConfigError(`Unknown option: ${arg}`);
    }
  }
  return { command, subcommand, operatorStep, help: false };
}

function redactorFor(config: SmokeConfig): SmokeRedactor {
  return createConfigRedactor(config);
}

function printSummary(
  phase: SmokeCasePhase,
  cases: SmokeCaseResult[],
  reportPaths: { jsonPath: string; markdownPath: string; evidence: { counts?: unknown } }
): void {
  const counts = {
    passed: cases.filter(item => item.outcome === 'passed').length,
    failed: cases.filter(item => item.outcome === 'failed').length,
    blocked: cases.filter(item => item.outcome === 'blocked').length,
    skipped: cases.filter(item => item.outcome === 'skipped').length,
  };
  process.stdout.write(
    `${phase}: ${counts.passed} passed, ${counts.failed} failed, ${counts.blocked} blocked, ${counts.skipped} skipped\n`
  );
  for (const item of cases.filter(entry => entry.outcome !== 'passed')) {
    process.stdout.write(`- ${item.id}: ${item.outcome}: ${item.actual}\n`);
  }
  process.stdout.write(`Evidence: ${reportPaths.markdownPath}\n`);
  process.stdout.write(`Evidence JSON: ${reportPaths.jsonPath}\n`);
}

function persist(
  reportDir: string,
  state: SmokeRunState,
  runner: SmokeRunner,
  redactor: SmokeRedactor
) {
  const merged = mergePhaseRun(state, {
    phase: runner.phase,
    cases: runner.cases,
    cleanup: runner.cleanup,
    operatorActions: runner.operatorActions,
    operatorFollowUps: runner.operatorFollowUps,
  });
  saveSmokeState(reportDir, merged);
  const report = writeSmokeReport(reportDir, merged, {
    browserCases: readBrowserCases(reportDir),
    redactor,
  });
  printSummary(runner.phase, runner.cases, report);
  return merged;
}

function outcomeExitCode(cases: SmokeCaseResult[]): number {
  return cases.some(item => item.outcome === 'failed' || item.outcome === 'blocked') ? 1 : 0;
}

async function execute(): Promise<number> {
  const { command, subcommand, operatorStep, help } = parseArgs(process.argv.slice(2));
  if (help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const config = loadSmokeConfig(process.env, { requireTokens: command !== 'report' });
  const redactor = redactorFor(config);

  if (command === 'report') {
    const state = loadSmokeState(config.reportDir);
    if (!state) throw new SmokeConfigError('No saved M0 smoke state; run api first');
    const report = writeSmokeReport(config.reportDir, state, {
      browserCases: readBrowserCases(config.reportDir),
      redactor,
    });
    process.stdout.write(`Evidence: ${report.markdownPath}\nEvidence JSON: ${report.jsonPath}\n`);
    return 0;
  }

  if (command === 'api') {
    const state = createSmokeState('api', createSmokeManifest(config));
    const metrics: SmokeRetryMetrics = { retries: 0 };
    const runner = createSmokeRunner({
      phase: 'api',
      manifest: state.manifest,
      reportDir: config.reportDir,
      redactor,
      metrics,
    });
    try {
      await runApiSmoke({ config, runner });
    } catch (error) {
      if (!(error instanceof SmokeFlowAbort)) {
        runner.cases.push({
          id: 'api.unexpected-error',
          phase: 'api',
          area: 'api',
          title: 'Unexpected harness failure',
          expected: 'flow completes or records a case failure',
          actual: `unexpected error: ${error instanceof Error ? error.name : 'unknown'}`,
          outcome: 'failed',
          retries: 0,
          failureEvidence: redactor(
            error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error'
          ).slice(0, 500),
          details: null,
        });
      }
    }
    persist(config.reportDir, state, runner, redactor);
    return outcomeExitCode(runner.cases);
  }

  if (command === 'verify') {
    const state = loadSmokeState(config.reportDir);
    if (!state) throw new SmokeConfigError('No saved M0 smoke state; run api first');
    const metrics: SmokeRetryMetrics = { retries: 0 };
    const runner = createSmokeRunner({
      phase: 'verify',
      manifest: state.manifest,
      reportDir: config.reportDir,
      redactor,
      metrics,
    });
    try {
      await runVerifySmoke({
        config,
        state,
        runner,
        ...(operatorStep ? { operatorStep } : {}),
        freshTokenA: config.freshActorTokenA,
      });
    } catch (error) {
      if (!(error instanceof SmokeFlowAbort)) throw error;
    }
    persist(config.reportDir, state, runner, redactor);
    return outcomeExitCode(runner.cases);
  }

  if (!subcommand) {
    throw new SmokeConfigError('local-ai requires prepare, run or verify');
  }
  const casePhase: SmokeCasePhase = 'local-ai';

  if (subcommand === 'prepare') {
    const state =
      loadSmokeState(config.reportDir) ?? createSmokeState('local-ai', createSmokeManifest(config));
    const metrics: SmokeRetryMetrics = { retries: 0 };
    const runner = createSmokeRunner({
      phase: casePhase,
      manifest: { ...state.manifest },
      reportDir: config.reportDir,
      redactor,
      metrics,
    });
    let planFile = '';
    await runner
      .runCase(
        {
          id: 'local-ai.prepare',
          area: 'local-ai',
          title: 'Prepare isolated local-AI workspace, skill copy, prompts and configurations',
          expected:
            'isolated workspace contains only the published skill copy; quick and feature configurations created',
        },
        async () => {
          const plan = await prepareLocalAi({ config, runner });
          planFile = `${plan.baseDir}/plan.json`;
          runner.addOperatorAction(
            `local-ai prepare created ${Object.keys(LOCAL_AI_PROMPT_FILES).length} prompts for ${plan.skillVersion}`
          );
          return {
            value: undefined,
            actual: `workspace and prompts prepared; quick=${plan.quickConfig.id} feature=${plan.featureConfig.id}`,
            details: {
              quickConfigVersion: plan.quickConfig.originalVersion,
              featureConfigVersion: plan.featureConfig.originalVersion,
              prompts: Object.keys(LOCAL_AI_PROMPT_FILES).length,
            },
          };
        }
      )
      .catch(error => {
        if (!(error instanceof SmokeFlowAbort)) throw error;
      });
    const merged = mergePhaseRun(state, {
      phase: casePhase,
      cases: runner.cases,
      cleanup: runner.cleanup,
      operatorActions: runner.operatorActions,
      operatorFollowUps: runner.operatorFollowUps,
    });
    saveSmokeState(config.reportDir, merged);
    const report = writeSmokeReport(config.reportDir, merged, {
      browserCases: readBrowserCases(config.reportDir),
      redactor,
    });
    printSummary(casePhase, runner.cases, report);
    if (planFile) process.stdout.write(`Local AI plan: ${planFile}\n`);
    return outcomeExitCode(runner.cases);
  }

  const state = loadSmokeState(config.reportDir);
  if (!state) throw new SmokeConfigError('No saved M0 smoke state; run api then local-ai prepare');
  const runTag = state.manifest.runId.slice(0, 8);
  const plan = loadLocalAiPlan(config, runTag);
  if (!plan) throw new SmokeConfigError('No local AI plan; run local-ai prepare first');
  const metrics: SmokeRetryMetrics = { retries: 0 };
  const runner = createSmokeRunner({
    phase: casePhase,
    manifest: { ...state.manifest },
    reportDir: config.reportDir,
    redactor,
    metrics,
  });
  try {
    if (subcommand === 'run') {
      await runLocalAi({ config, runner, plan });
    } else {
      await verifyLocalAi({ config, runner, plan });
    }
  } catch (error) {
    if (!(error instanceof SmokeFlowAbort)) throw error;
  }
  const merged = mergePhaseRun(state, {
    phase: casePhase,
    cases: runner.cases,
    cleanup: runner.cleanup,
    operatorActions: runner.operatorActions,
    operatorFollowUps: runner.operatorFollowUps,
  });
  merged.manifest = {
    ...state.manifest,
    ...runner.manifest,
    workspaces: runner.manifest.workspaces,
  };
  saveSmokeState(config.reportDir, merged);
  const report = writeSmokeReport(config.reportDir, merged, {
    browserCases: readBrowserCases(config.reportDir),
    redactor,
  });
  printSummary(casePhase, runner.cases, report);
  return outcomeExitCode(runner.cases);
}

execute()
  .then(code => {
    process.exitCode = code;
  })
  .catch(error => {
    if (error instanceof SmokeConfigError) {
      process.stderr.write(`${error.message}\n`);
    } else {
      process.stderr.write(
        `${error instanceof Error ? error.name : 'Error'}: ${error instanceof Error ? error.message : String(error)}\n`
      );
    }
    process.exitCode = 1;
  });
