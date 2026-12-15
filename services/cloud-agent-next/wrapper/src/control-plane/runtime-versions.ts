import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { safeSandboxRuntimeVersion } from '../../../src/shared/sandbox-status.js';

const exec = promisify(execFile);

export const RUNTIME_VERSION_TIMEOUT_MS = 5_000;

export async function readKiloCliVersion(
  cli: string,
  timeoutMs = RUNTIME_VERSION_TIMEOUT_MS
): Promise<string | null> {
  try {
    const { stdout } = await exec(cli, ['--version'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 4_096,
    });
    return safeSandboxRuntimeVersion(stdout.trim().replace(/^kilo2 v/, ''));
  } catch {
    return null;
  }
}
