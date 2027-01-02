import {
  CONTROL_SUPERVISOR_PATH,
  ENVIRONMENT_BUILDER_PATH,
} from '../sandbox-control/container-paths.js';
import {
  sanitizeDiagnosticToken,
  type ControlDiagnosticFields,
} from '../sandbox-control/diagnostics.js';
import type { ProviderStartupCommand } from '../sandbox-control/provider.js';
import { RUNTIME_BUN_PATH } from '../shared/runtime-distribution.js';

export type MainProcessIdentity =
  | 'sleep'
  | 'supervisor'
  | 'environment-builder'
  | 'startup'
  | 'ambiguous';

/** The main processes a native start can issue; the image default `sleep` is not one. */
export type NativeMainProcess = Extract<MainProcessIdentity, 'supervisor' | 'environment-builder'>;

export type MainProcessProbePhase = 'exec' | 'output';

/**
 * One read of `/proc/1/cmdline` and the identity it decided. Everything except a
 * recognised cmdline is `ambiguous`; the kind keeps why, for diagnostics only.
 * `deadline` is a read cut off by the caller's deadline, so it saw nothing.
 */
export type MainProcessObservation =
  | { kind: 'cmdline'; identity: MainProcessIdentity; cmdline: Uint8Array }
  | { kind: 'exit_code'; identity: 'ambiguous'; exitCode: number }
  | { kind: 'deadline'; identity: 'ambiguous'; phase: MainProcessProbePhase | undefined }
  | { kind: 'error'; identity: 'ambiguous'; error: unknown };

/** The argv a native start issues for each main process, matching its identity bytes. */
export const NATIVE_MAIN_PROCESS_ARGV: Record<NativeMainProcess, readonly string[]> = {
  supervisor: ['/bin/sh', CONTROL_SUPERVISOR_PATH],
  'environment-builder': [RUNTIME_BUN_PATH, ENVIRONMENT_BUILDER_PATH],
};

const encodeCmdline = (argv: readonly string[]) => new TextEncoder().encode(argv.join('\0'));
const MAIN_PROCESS_SLEEP_CMDLINE = encodeCmdline(['sleep', 'infinity']);
const MAIN_PROCESS_SUPERVISOR_CMDLINE = encodeCmdline(NATIVE_MAIN_PROCESS_ARGV.supervisor);
const MAIN_PROCESS_BUILDER_CMDLINE = encodeCmdline(NATIVE_MAIN_PROCESS_ARGV['environment-builder']);

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function withoutTrailingNul(cmdline: Uint8Array): Uint8Array {
  return cmdline.byteLength > 0 && cmdline[cmdline.byteLength - 1] === 0
    ? cmdline.subarray(0, cmdline.byteLength - 1)
    : cmdline;
}

/**
 * Classify PID 1 from its `/proc/1/cmdline` bytes. The known main processes are
 * the image default `sleep infinity`, the native supervisor entrypoint and the
 * environment builder; a trailing NUL is tolerated. Timeout, non-zero, empty,
 * and anything else (including a runtime installer that has not handed off
 * yet) is ambiguous and must fail the launch rather than guess.
 */
export function classifyMainProcess(
  cmdline: Uint8Array,
  command?: ProviderStartupCommand
): MainProcessIdentity {
  const trimmed = withoutTrailingNul(cmdline);
  if (bytesEqual(trimmed, MAIN_PROCESS_SUPERVISOR_CMDLINE)) return 'supervisor';
  if (bytesEqual(trimmed, MAIN_PROCESS_BUILDER_CMDLINE)) return 'environment-builder';
  if (command && bytesEqual(trimmed, new TextEncoder().encode(command.argv.join('\0'))))
    return 'startup';
  if (bytesEqual(trimmed, MAIN_PROCESS_SLEEP_CMDLINE)) return 'sleep';
  return 'ambiguous';
}

export function observeCmdline(
  cmdline: Uint8Array,
  command?: ProviderStartupCommand
): MainProcessObservation {
  return { kind: 'cmdline', identity: classifyMainProcess(cmdline, command), cmdline };
}

/**
 * Diagnostic fields for the last observation a check completed, or `none` when
 * every read was cut off. Only fixed known commands can be logged. Startup and
 * unknown argv can contain a short-lived artifact grant.
 */
export function mainProcessObservationFields(
  observation: MainProcessObservation | null
): ControlDiagnosticFields {
  if (observation === null) return { lastSeen: 'none' };
  const fields: ControlDiagnosticFields = {
    lastSeen: observation.kind,
    lastIdentity: observation.identity,
  };
  switch (observation.kind) {
    case 'cmdline': {
      const argv = new TextDecoder().decode(withoutTrailingNul(observation.cmdline)).split('\0');
      const cmdline =
        observation.identity === 'supervisor' || observation.identity === 'sleep'
          ? argv.join(' ')
          : observation.cmdline.byteLength === 0
            ? 'empty'
            : 'redacted';
      return {
        ...fields,
        lastCmdline: cmdline === '' ? 'empty' : sanitizeDiagnosticToken(cmdline),
        lastCmdlineBytes: observation.cmdline.byteLength,
      };
    }
    case 'exit_code':
      return { ...fields, lastExitCode: observation.exitCode };
    case 'error':
      return {
        ...fields,
        lastErrorName:
          observation.error instanceof Error
            ? sanitizeDiagnosticToken(observation.error.name)
            : 'unknown',
        lastCause:
          observation.error instanceof Error
            ? sanitizeDiagnosticToken(observation.error.message)
            : 'unknown',
      };
    case 'deadline':
      return fields;
  }
}
