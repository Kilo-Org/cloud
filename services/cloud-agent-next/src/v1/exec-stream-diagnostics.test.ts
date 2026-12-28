import { afterEach, expect, it, vi } from 'vitest';
import type { SandboxProcessRecord } from '../control-plane/sandbox/sandbox-processes.js';
import { logger } from '../logger.js';
import { streamExec } from './exec-stream.js';

const pid = 'process-1';
const credentials = (exp: number) => ({
  previewCredential: { kind: 'pat', patId: 'pat-1', exp } as const,
  revalidate: vi.fn(async () => true),
});
const process = (status: 'running' | 'exited') =>
  ({
    pid,
    status,
    exitCode: status === 'exited' ? 0 : null,
    signal: null,
    timedOut: false,
    lastSeq: 0,
  }) as SandboxProcessRecord;
const frames = async (response: Response) =>
  (await response.text())
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as unknown);

function captureDiagnostics() {
  const entries: Array<{ level: string; fields: Record<string, unknown>; message: string }> = [];
  const record = (level: string) => (fields: Record<string, unknown>) => (message: string) => {
    if (fields.diagnosticEvent === 'cloud_agent_sandbox_v1_stream_terminated') {
      entries.push({ level, fields, message });
    }
  };
  vi.spyOn(logger, 'withFields').mockImplementation(((fields: Record<string, unknown>) => ({
    info: record('info')(fields),
    warn: record('warn')(fields),
    error: record('error')(fields),
  })) as unknown as typeof logger.withFields);
  return entries;
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('attributes a rejected backend read by exception name without logging its message', async () => {
  const diagnostics = captureDiagnostics();
  const readWorkspaceProcessOutput = vi
    .fn()
    .mockRejectedValue(new TypeError('backend detail secret-token'));
  const control = { readWorkspaceProcessOutput };
  await expect(
    frames(streamExec(control, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'exit', exitCode: null, error: 'stream_unavailable' },
  ]);

  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]?.level).toBe('warn');
  expect(diagnostics[0]?.fields).toMatchObject({
    route: 'exec',
    reason: 'stream_unavailable',
    errorName: 'TypeError',
  });
  expect(diagnostics[0]?.fields).not.toHaveProperty('errorCode');
  expect(JSON.stringify(diagnostics)).not.toContain('secret-token');
  expect(JSON.stringify(diagnostics)).not.toContain('backend detail');
});

it('attributes an unsuccessful result by code without logging its message', async () => {
  const diagnostics = captureDiagnostics();
  const readWorkspaceProcessOutput = vi.fn().mockResolvedValue({
    ok: false,
    error: { code: 'not_ready', message: 'backend detail secret-token', retryable: true },
  });
  const control = { readWorkspaceProcessOutput };
  await expect(
    frames(streamExec(control, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'exit', exitCode: null, error: 'stream_unavailable' },
  ]);

  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]?.fields).toMatchObject({
    route: 'exec',
    reason: 'stream_unavailable',
    errorCode: 'not_ready',
  });
  expect(diagnostics[0]?.fields).not.toHaveProperty('errorName');
  expect(JSON.stringify(diagnostics)).not.toContain('secret-token');
  expect(JSON.stringify(diagnostics)).not.toContain('backend detail');
});

it('attributes a terminal drain read failure without changing the emitted frames', async () => {
  const diagnostics = captureDiagnostics();
  const readWorkspaceProcessOutput = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      chunks: [{ seq: 0, stream: 'stdout', data: btoa('first') }],
      process: process('exited'),
    })
    .mockResolvedValueOnce({
      ok: false,
      error: { code: 'protocol_error', message: 'secret-token', retryable: true },
    });
  const control = { readWorkspaceProcessOutput };
  await expect(
    frames(streamExec(control, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'output', seq: 0, stream: 'stdout', data: btoa('first'), encoding: 'base64' },
    { type: 'exit', exitCode: null, error: 'stream_unavailable' },
  ]);

  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]?.fields).toMatchObject({
    route: 'exec',
    reason: 'stream_unavailable',
    errorCode: 'protocol_error',
  });
  expect(JSON.stringify(diagnostics)).not.toContain('secret-token');
});

it('maps untrusted error names and codes to a bounded fallback', async () => {
  const rejectedDiagnostics = captureDiagnostics();
  const rejectedError = new Error('secret-token');
  rejectedError.name = 'CustomerDefinedError';
  const rejectedControl = {
    readWorkspaceProcessOutput: vi.fn().mockRejectedValue(rejectedError),
  };
  await frames(streamExec(rejectedControl, credentials(Date.now() / 1000 + 30), pid));
  expect(rejectedDiagnostics[0]?.fields).toMatchObject({
    route: 'exec',
    reason: 'stream_unavailable',
    errorName: 'unknown',
  });
  expect(JSON.stringify(rejectedDiagnostics)).not.toContain('CustomerDefinedError');
  expect(JSON.stringify(rejectedDiagnostics)).not.toContain('secret-token');

  vi.restoreAllMocks();
  const rejectedCodeDiagnostics = captureDiagnostics();
  const rejectedCodeControl = {
    readWorkspaceProcessOutput: vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'customer-controlled-code', message: 'secret-token', retryable: false },
    }),
  };
  await frames(streamExec(rejectedCodeControl, credentials(Date.now() / 1000 + 30), pid));
  expect(rejectedCodeDiagnostics[0]?.fields).toMatchObject({
    route: 'exec',
    reason: 'stream_unavailable',
    errorCode: 'unknown',
  });
  expect(JSON.stringify(rejectedCodeDiagnostics)).not.toContain('customer-controlled-code');
  expect(JSON.stringify(rejectedCodeDiagnostics)).not.toContain('secret-token');
});
