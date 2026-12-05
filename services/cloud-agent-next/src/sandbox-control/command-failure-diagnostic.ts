import type { ControlPlaneCommandFailure } from '../shared/control-plane-protocol.js';

/** The shell status kind; other statuses have none. */
export const COMMAND_FAILURE_KINDS = [
  'shell_rejected',
  'command_not_found',
  'not_executable',
] as const;
export type CommandFailureKind = (typeof COMMAND_FAILURE_KINDS)[number];

/**
 * Programs a failed setup command may name. Only a fixed, public tool name is
 * safe here: the command redactor knows env values and secret-named keys, not
 * every credential, and a one-word command can be a credential itself. Every
 * other first word is omitted.
 */
const KNOWN_COMMAND_PROGRAMS: ReadonlySet<string> = new Set([
  'apk',
  'apt',
  'apt-get',
  'asdf',
  'bash',
  'brew',
  'bun',
  'bundle',
  'cargo',
  'cmake',
  'composer',
  'corepack',
  'curl',
  'deno',
  'dnf',
  'docker',
  'docker-compose',
  'dotnet',
  'echo',
  'env',
  'gem',
  'git',
  'go',
  'gradle',
  'java',
  'kubectl',
  'make',
  'mise',
  'mvn',
  'node',
  'npm',
  'npx',
  'php',
  'pip',
  'pip3',
  'pnpm',
  'poetry',
  'printf',
  'python',
  'python3',
  'ruby',
  'rustc',
  'sh',
  'sudo',
  'uv',
  'wget',
  'yarn',
  'yum',
  'zsh',
]);

export type CommandFailureDiagnostic = {
  commandLength: number;
  commandProgram?: string;
  failureKind?: CommandFailureKind;
};

function commandFailureKind(exitCode: number): CommandFailureKind | undefined {
  switch (exitCode) {
    case 2:
      return 'shell_rejected';
    case 126:
      return 'not_executable';
    case 127:
      return 'command_not_found';
    default:
      return undefined;
  }
}

/**
 * The diagnostic identity of one failed setup command. It is derived from the
 * redacted command text already in `session.ready`, never the raw command: the
 * length and the failure kind group similar failures, and the program is a
 * fixed label only for a known tool. The fields group similar failures, not
 * exact commands; no text, output or digest is emitted.
 */
export function commandFailureDiagnostic(
  failure: Pick<ControlPlaneCommandFailure, 'commandText' | 'exitCode'>
): CommandFailureDiagnostic {
  const [firstWord = ''] = failure.commandText.trimStart().split(/\s+/, 1);
  const failureKind = commandFailureKind(failure.exitCode);
  return {
    commandLength: failure.commandText.length,
    ...(KNOWN_COMMAND_PROGRAMS.has(firstWord) ? { commandProgram: firstWord } : {}),
    ...(failureKind === undefined ? {} : { failureKind }),
  };
}
