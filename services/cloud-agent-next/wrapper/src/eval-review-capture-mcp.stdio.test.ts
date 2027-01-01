import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

type JsonRpcMessage = { id?: number | string; result?: unknown; error?: unknown };

describe('eval-review-capture-mcp stdio server', () => {
  let child: ChildProcessWithoutNullStreams | undefined;
  const pending = new Map<string | number, (message: JsonRpcMessage) => void>();

  beforeAll(async () => {
    const entry = fileURLToPath(new URL('./eval-review-capture-mcp.ts', import.meta.url));
    const outdir = mkdtempSync(join(tmpdir(), 'ermcp-'));
    const build = await Bun.build({
      entrypoints: [entry],
      outdir,
      naming: 'eval-review-capture-mcp',
      target: 'bun',
      minify: true,
    });
    const outputPath = build.outputs[0]?.path;
    if (!build.success || !outputPath) throw new Error('capture binary build failed');
    const source = readFileSync(outputPath, 'utf8');
    if (!source.startsWith('#!/usr/bin/env bun')) {
      throw new Error('capture binary is missing its shebang');
    }
    chmodSync(outputPath, 0o755);

    child = spawn(outputPath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const reader = createInterface({ input: child.stdout });
    reader.on('line', line => {
      const message = JSON.parse(line) as JsonRpcMessage;
      const id = message.id;
      if (id !== undefined) {
        pending.get(id)?.(message);
        pending.delete(id);
      }
    });
  });

  afterAll(() => {
    child?.kill();
  });

  function request(id: number, method: string, params?: unknown): Promise<JsonRpcMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 10_000);
      pending.set(id, message => {
        clearTimeout(timer);
        resolve(message);
      });
      child!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  test('lists submit_eval_review and validates accepted and rejected payloads', async () => {
    const init = await request(1, 'initialize', { protocolVersion: '2025-03-26' });
    expect(init.result).toMatchObject({
      protocolVersion: '2025-03-26',
      serverInfo: { name: 'eval_review' },
    });
    const listed = await request(2, 'tools/list');
    expect(listed.result).toMatchObject({
      tools: [{ name: 'submit_eval_review' }],
    });

    const valid = await request(3, 'tools/call', {
      name: 'submit_eval_review',
      arguments: {
        summary: 'Finds one defect.',
        recommendation: 'Address before merge',
        findings: [
          {
            path: 'src/widget.ts',
            lineStart: 4,
            lineEnd: 6,
            severity: 'warning',
            category: 'correctness',
            title: 'Off-by-one',
            body: 'The loop skips the last item.',
            confidence: 0.9,
          },
        ],
      },
    });
    const validPayload = JSON.parse(
      (valid.result as { content: Array<{ text: string }> }).content[0]!.text
    );
    expect(validPayload).toEqual({ ok: true, findings: 1 });

    const invalid = await request(4, 'tools/call', {
      name: 'submit_eval_review',
      arguments: {
        summary: ' ',
        recommendation: 'Address before merge',
        findings: [
          {
            path: '/absolute.ts',
            lineStart: 0,
            lineEnd: 1,
            severity: 'blocker',
            category: 'style',
            title: '',
            body: 'x'.repeat(2001),
            confidence: 2,
          },
        ],
      },
    });
    const invalidResult = invalid.result as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(invalidResult.isError).toBeUndefined();
    const invalidPayload = JSON.parse(invalidResult.content[0]!.text);
    expect(invalidPayload.ok).toBe(false);
    expect(invalidPayload.issues.length).toBeGreaterThan(0);
  });
});
