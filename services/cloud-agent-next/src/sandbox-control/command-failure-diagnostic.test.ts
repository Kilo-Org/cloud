import { describe, expect, it } from 'vitest';
import { commandFailureDiagnostic } from './command-failure-diagnostic.js';

describe('commandFailureDiagnostic', () => {
  it('labels a known tool and maps the shell failure statuses', () => {
    expect(commandFailureDiagnostic({ commandText: 'npm run build', exitCode: 1 })).toEqual({
      commandLength: 13,
      commandProgram: 'npm',
    });
    expect(commandFailureDiagnostic({ commandText: 'if [ -f x ]; then', exitCode: 2 })).toEqual({
      commandLength: 17,
      failureKind: 'shell_rejected',
    });
    expect(commandFailureDiagnostic({ commandText: 'pnpm install', exitCode: 126 })).toEqual({
      commandLength: 12,
      commandProgram: 'pnpm',
      failureKind: 'not_executable',
    });
    expect(
      commandFailureDiagnostic({ commandText: 'kilo-test-missing-command', exitCode: 127 })
    ).toEqual({
      commandLength: 25,
      failureKind: 'command_not_found',
    });
  });

  it('omits a syntax-valid canary used as the first word or the whole command', () => {
    const canary = 'canary_inline_token_value';
    const withArgument = commandFailureDiagnostic({
      commandText: `${canary} install`,
      exitCode: 127,
    });
    const alone = commandFailureDiagnostic({ commandText: canary, exitCode: 1 });

    expect(withArgument).not.toHaveProperty('commandProgram');
    expect(alone).not.toHaveProperty('commandProgram');
    expect(JSON.stringify({ ...withArgument, ...alone })).not.toContain(canary);
  });
});
