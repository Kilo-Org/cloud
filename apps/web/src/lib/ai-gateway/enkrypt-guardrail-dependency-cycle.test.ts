import { describe, expect, it } from '@jest/globals';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';

const WEB_APP_DIR = resolve(__dirname, '../../..');
const DEPCRUISE_BIN = resolve(
  WEB_APP_DIR,
  'node_modules/dependency-cruiser/bin/dependency-cruise.mjs'
);

type DepcruiseReport = {
  summary: {
    violations: Array<{
      from: string;
      to: string;
      rule: { name: string };
      cycle?: Array<{ name: string }>;
    }>;
  };
};

function runCircularDependencyCheck(entryPoints: readonly string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      process.execPath,
      [
        DEPCRUISE_BIN,
        '--config',
        '.dependency-cruiser.circular.js',
        '--output-type',
        'json',
        ...entryPoints,
      ],
      { cwd: WEB_APP_DIR, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ exitCode: 0, stdout, stderr });
          return;
        }
        if (typeof error.code === 'number') {
          resolvePromise({ exitCode: error.code, stdout, stderr });
          return;
        }
        reject(error);
      }
    );
  });
}

describe('Enkrypt guardrail credit-reservation module graph', () => {
  it('has no circular dependencies under the web dependency-cruiser rule', async () => {
    const { exitCode, stdout, stderr } = await runCircularDependencyCheck([
      '../../packages/web-shared/src/lib/ai-gateway/enkrypt-guardrail/credit-reservation.ts',
      '../../packages/web-shared/src/lib/ai-gateway/enkrypt-guardrail/verdict-cache.ts',
      '../../packages/web-shared/src/lib/ai-gateway/enkrypt-guardrail/usage.ts',
      '../../packages/web-shared/src/lib/ai-gateway/enkrypt-guardrail/admission.ts',
      '../../packages/web-shared/src/lib/ai-gateway/enkrypt-guardrail/input-guardrail.ts',
    ]);

    expect(stderr).toBe('');
    const report = JSON.parse(stdout) as DepcruiseReport;
    expect(report.summary.violations).toEqual([]);
    expect(exitCode).toBe(0);
  }, 30_000);
});
