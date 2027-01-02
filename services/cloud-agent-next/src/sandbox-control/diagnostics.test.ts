import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../logger.js';
import {
  CONTROL_DIAGNOSTIC_STRING_CHARSET,
  CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH,
  logControlDiagnostic,
  sanitizeDiagnosticToken,
} from './diagnostics.js';

function captureDiagnostics() {
  const lines: Array<{ level: string; fields: Record<string, unknown>; message: string }> = [];
  vi.spyOn(logger, 'withFields').mockImplementation(((fields: Record<string, unknown>) => ({
    info: (message: string) => lines.push({ level: 'info', fields, message }),
    warn: (message: string) => lines.push({ level: 'warn', fields, message }),
    error: (message: string) => lines.push({ level: 'error', fields, message }),
  })) as unknown as typeof logger.withFields);
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('logControlDiagnostic', () => {
  it('redacts free-text error messages in cause labels', () => {
    const lines = captureDiagnostics();
    logControlDiagnostic(
      'sandbox_operation_failed',
      { cause: 'exec failed: no such container' },
      'warn'
    );

    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe('warn');
    expect(lines[0].fields.cause).toBe('redacted');
  });

  it('preserves a bounded cause label', () => {
    const lines = captureDiagnostics();
    logControlDiagnostic('sandbox_operation_failed', { cause: 'instance_confirmed' }, 'info');
    expect(lines[0].fields.cause).toBe('instance_confirmed');
  });

  it('keeps bounded structured token labels intact', () => {
    const lines = captureDiagnostics();
    logControlDiagnostic('cloud_agent_sandbox_v1_failure', {
      route: sanitizeDiagnosticToken('POST /v1/sandboxes'),
    });
    expect(lines[0].fields.route).toBe('POST__v1_sandboxes');
  });
});

describe('sanitizeDiagnosticToken', () => {
  it('keeps allowed characters and replaces disallowed ones', () => {
    expect(sanitizeDiagnosticToken('acme/widgets')).toBe('acme_widgets');
    expect(sanitizeDiagnosticToken('group/sub/project')).toBe('group_sub_project');
    expect(sanitizeDiagnosticToken('POST /v1/sandboxes')).toBe('POST__v1_sandboxes');
    expect(sanitizeDiagnosticToken('observe:active')).toBe('observe:active');
  });

  it('bounds length and charset', () => {
    const token = sanitizeDiagnosticToken(`${'x'.repeat(300)}/y`);
    expect(token.length).toBeLessThanOrEqual(CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH);
    expect(token).toMatch(CONTROL_DIAGNOSTIC_STRING_CHARSET);
  });
});
