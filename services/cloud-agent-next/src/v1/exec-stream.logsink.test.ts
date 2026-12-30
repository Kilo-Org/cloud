import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { SandboxProcessRecord } from '../control-plane/sandbox/sandbox-processes.js';
import { logger } from '../logger.js';
import {
  CONTROL_DIAGNOSTIC_STRING_CHARSET,
  CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH,
} from '../sandbox-control/diagnostics.js';
import { streamExec } from './exec-stream.js';

const pid = 'process-1';
const credentials = (exp: number) => ({
  previewCredential: { kind: 'pat', patId: 'pat-1', exp } as const,
  revalidate: vi.fn(async () => true),
});

function captureLogSink() {
  const lines: Array<{ level: string; fields: Record<string, unknown>; message: string }> = [];
  vi.spyOn(logger, 'withFields').mockImplementation(((fields: Record<string, unknown>) => ({
    info: (message: string) => lines.push({ level: 'info', fields, message }),
    warn: (message: string) => lines.push({ level: 'warn', fields, message }),
    error: (message: string) => lines.push({ level: 'error', fields, message }),
  })) as unknown as typeof logger.withFields);
  return lines;
}

const frames = async (response: Response) =>
  (await response.text())
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as unknown);

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('attributes an ok:false output page to its control error code without changing the client frame', async () => {
  const lines = captureLogSink();
  const control = {
    readWorkspaceProcessOutput: vi.fn(async () => ({
      ok: false as const,
      error: { code: 'workspace_not_ready', message: 'Workspace not ready', retryable: true },
    })),
  };

  await expect(
    frames(streamExec(control, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'exit', exitCode: null, error: 'stream_unavailable' },
  ]);

  expect(lines).toHaveLength(1);
  expect(lines[0].level).toBe('warn');
  expect(lines[0].fields).toMatchObject({
    logTag: 'sandbox_control',
    diagnosticEvent: 'cloud_agent_sandbox_v1_stream_terminated',
    route: 'exec',
    reason: 'stream_unavailable',
    errorName: 'ControlPlaneRequestError',
    errorCode: 'workspace_not_ready',
  });
});

it('preserves a rejected backend read name and code as sanitized bounded log fields', async () => {
  const lines = captureLogSink();
  const control = {
    readWorkspaceProcessOutput: vi.fn(async () => {
      const error = new Error('sensitive backend message token=abc123');
      error.name = `Bad/Name ${'x'.repeat(200)}`;
      Object.assign(error, { code: 'socket:closed/secret-value' });
      throw error;
    }),
  };

  await expect(
    frames(streamExec(control, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'exit', exitCode: null, error: 'stream_unavailable' },
  ]);

  expect(lines).toHaveLength(1);
  const fields = lines[0].fields;
  expect(fields.route).toBe('exec');
  expect(fields.reason).toBe('stream_unavailable');
  expect(fields.errorName).toMatch(CONTROL_DIAGNOSTIC_STRING_CHARSET);
  expect(fields.errorCode).toMatch(CONTROL_DIAGNOSTIC_STRING_CHARSET);
  expect(String(fields.errorName).length).toBeLessThanOrEqual(CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH);
  expect(String(fields.errorCode).length).toBeLessThanOrEqual(CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH);
  expect(fields.errorName).toBe(`Bad_Name_${'x'.repeat(119)}`);
  expect(fields.errorCode).toBe('socket:closed_secret-value');
  expect(JSON.stringify(fields)).not.toContain('sensitive backend message');
  expect(JSON.stringify(fields)).not.toContain('abc123');
});

it('falls back to a bounded unknown error name for non-Error backend rejections', async () => {
  const lines = captureLogSink();
  const control = {
    readWorkspaceProcessOutput: vi.fn(() => Promise.reject('plain rejection with secret text')),
  };

  await expect(
    frames(streamExec(control, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'exit', exitCode: null, error: 'stream_unavailable' },
  ]);

  expect(lines).toHaveLength(1);
  expect(lines[0].fields).toMatchObject({
    route: 'exec',
    reason: 'stream_unavailable',
    errorName: 'unknown',
    errorCode: 'unknown',
  });
  expect(JSON.stringify(lines[0].fields)).not.toContain('plain rejection');
});

it('records closed platform failure codes for missing and incomplete process results', async () => {
  const missingLines = captureLogSink();
  const missingControl = {
    readWorkspaceProcessOutput: vi.fn(async () => ({
      ok: true as const,
      chunks: [],
      process: null as SandboxProcessRecord | null,
    })),
  };

  await expect(
    frames(streamExec(missingControl, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'exit', exitCode: null, error: 'stream_unavailable' },
  ]);
  expect(missingLines).toHaveLength(1);
  expect(missingLines[0].fields).toMatchObject({
    route: 'exec',
    reason: 'stream_unavailable',
    errorName: 'ExecStreamError',
    errorCode: 'process_result_unavailable',
  });

  vi.restoreAllMocks();
  const incompleteLines = captureLogSink();
  const exited = {
    pid,
    status: 'exited' as const,
    exitCode: 0,
    signal: null,
    timedOut: false,
    lastSeq: 2,
    error: null,
  };
  const incompleteControl = {
    readWorkspaceProcessOutput: vi.fn(async () => ({
      ok: true as const,
      chunks: [{ seq: 0, stream: 'stdout' as const, data: btoa('first') }],
      process: exited,
    })),
  };

  await expect(
    frames(streamExec(incompleteControl, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'output', seq: 0, stream: 'stdout', data: btoa('first'), encoding: 'base64' },
    { type: 'exit', exitCode: null, error: 'stream_unavailable' },
  ]);
  expect(incompleteLines).toHaveLength(1);
  expect(incompleteLines[0].fields).toMatchObject({
    route: 'exec',
    reason: 'stream_unavailable',
    errorName: 'ExecStreamError',
    errorCode: 'terminal_output_incomplete',
  });
});
