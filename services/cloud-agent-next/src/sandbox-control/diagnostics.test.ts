import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../logger.js';
import {
  CONTROL_DIAGNOSTIC_STRING_CHARSET,
  CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH,
  diagnosticCause,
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

describe('diagnosticCause', () => {
  it('returns closed-vocabulary causes with spaces normalized', () => {
    expect(diagnosticCause('idle')).toBe('idle');
    expect(diagnosticCause('instance confirmed')).toBe('instance_confirmed');
    expect(diagnosticCause('stop retries exhausted')).toBe('stop_retries_exhausted');
    expect(diagnosticCause('observe:active')).toBe('observe:active');
  });

  it('maps unknown values and free-text error messages to other', () => {
    expect(diagnosticCause('native_image_unavailable')).toBe('other');
    expect(diagnosticCause('exec failed: no such container')).toBe('other');
    expect(diagnosticCause('Error')).toBe('other');
    expect(diagnosticCause('temporary-artifact-credential')).toBe('other');
    expect(diagnosticCause('')).toBe('other');
  });
});

describe('logControlDiagnostic', () => {
  it('emits a bounded cause label for free-text error messages', () => {
    const lines = captureDiagnostics();
    const messages = [
      'exec failed: no such container',
      'container start failed after taking effect',
      'native image unavailable',
    ];
    for (const message of messages) {
      logControlDiagnostic('sandbox_operation_failed', { cause: diagnosticCause(message) }, 'warn');
    }

    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.level).toBe('warn');
      expect(line.fields.cause).toBe('other');
      expect(line.fields.cause).toMatch(CONTROL_DIAGNOSTIC_STRING_CHARSET);
      expect(String(line.fields.cause).length).toBeLessThanOrEqual(
        CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH
      );
    }
    expect(new Set(lines.map(line => line.fields.cause))).toEqual(new Set(['other']));
  });

  it('preserves a closed-vocabulary cause and normalizes its label', () => {
    const lines = captureDiagnostics();
    logControlDiagnostic(
      'sandbox_operation_failed',
      { cause: diagnosticCause('instance confirmed') },
      'info'
    );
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
