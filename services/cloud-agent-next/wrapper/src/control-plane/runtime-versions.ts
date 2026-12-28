import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { safeSandboxRuntimeVersion } from '../../../src/shared/sandbox-status.js';

const execFileAsync = promisify(execFile);

export const RUNTIME_VERSION_TIMEOUT_MS = 5_000;

type VersionProbeOptions = {
  encoding: 'utf8';
  timeout: number;
  killSignal: 'SIGKILL';
  maxBuffer: number;
};

type VersionProbeExec = (
  cli: string,
  args: readonly string[],
  options: VersionProbeOptions
) => Promise<{ stdout: string }>;

export type ReadKiloCliVersionOptions = {
  timeoutMs?: number;
  exec?: VersionProbeExec;
};

const defaultExec: VersionProbeExec = async (cli, args, options) => {
  const { stdout } = await execFileAsync(cli, [...args], options);
  return { stdout };
};

export async function readKiloCliVersion(
  cli: string,
  { timeoutMs = RUNTIME_VERSION_TIMEOUT_MS, exec = defaultExec }: ReadKiloCliVersionOptions = {}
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
