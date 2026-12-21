import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT_PATH = fileURLToPath(new URL('../pipelines/recreate-stream.sh', import.meta.url).href);
const STREAM_NAME = 'o11y_test_stream';
const PIPELINE_NAME = 'o11y_test_pipeline';

const FAKE_NPX = `#!/usr/bin/env bash
set -euo pipefail
printf 'npx %s\\n' "$*" >> "$FAKE_LOG"
case "$*" in
  *"pipelines streams create"*)
    touch "$FAKE_MARKER"
    ;;
  *"pipelines streams list"*)
    if [[ -f "$FAKE_MARKER" ]]; then
      printf '[{"name":"${STREAM_NAME}","id":"stream-new-2"}]\\n'
    else
      printf '[{"name":"${STREAM_NAME}","id":"stream-old-1"}]\\n'
    fi
    ;;
  *"pipelines list"*)
    printf '[{"name":"${PIPELINE_NAME}","id":"pipeline-old-3"}]\\n'
    ;;
esac
`;

const FAKE_CURL = `#!/usr/bin/env bash
set -euo pipefail
printf 'curl %s\\n' "$*" >> "$FAKE_LOG"
`;

interface RunResult {
  status: number | null;
  stderr: string;
  log: string;
  configAfter: string;
}

function runScript(wranglerConfig: string): RunResult {
  const dir = mkdtempSync(join(tmpdir(), 'recreate-stream-'));
  const binDir = join(dir, 'bin');
  const logPath = join(dir, 'calls.log');
  try {
    mkdirSync(binDir);
    writeFileSync(logPath, '');
    writeFileSync(join(dir, 'schema.json'), '{}');
    writeFileSync(join(dir, 'wrangler.jsonc'), wranglerConfig);
    for (const [name, contents] of [
      ['npx', FAKE_NPX],
      ['curl', FAKE_CURL],
    ] as const) {
      const file = join(binDir, name);
      writeFileSync(file, contents);
      chmodSync(file, 0o755);
    }

    const result = spawnSync(
      'bash',
      [SCRIPT_PATH, STREAM_NAME, 'schema.json', PIPELINE_NAME, 'o11y_test_sink'],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          CLOUDFLARE_API_TOKEN: 'test-token',
          FAKE_LOG: logPath,
          FAKE_MARKER: join(dir, 'created'),
        },
      }
    );

    return {
      status: result.status,
      stderr: result.stderr,
      log: readFileSync(logPath, 'utf8'),
      configAfter: readFileSync(join(dir, 'wrangler.jsonc'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('recreate-stream.sh', () => {
  it('rejects a missing old stream ID before deleting resources', () => {
    const { status, stderr, log } = runScript('{\n  "stream": "different-id"\n}\n');

    expect(status).toBe(1);
    expect(stderr).toContain('old stream ID stream-old-1 not found in wrangler.jsonc');
    expect(log.trim().split('\n')).toEqual([
      'npx wrangler pipelines streams list --json',
      'npx wrangler pipelines list --json',
    ]);
  });

  it('deletes, recreates, updates config, and deploys when the old stream ID is present', () => {
    const { status, log, configAfter } = runScript('{\n  "stream": "stream-old-1"\n}\n');

    expect(status).toBe(0);
    const lines = log.trim().split('\n');
    const deletePipeline = lines.findIndex(
      line => line.includes('-X DELETE') && line.includes('/pipelines/pipeline-old-3')
    );
    const deleteStream = lines.findIndex(
      line => line.includes('-X DELETE') && line.includes('/streams/stream-old-1')
    );
    const createStream = lines.findIndex(line =>
      line.includes('npx wrangler pipelines streams create')
    );
    const createPipeline = lines.findIndex(
      line =>
        line.startsWith('npx wrangler pipelines create') &&
        !line.includes('pipelines streams create')
    );
    const deploy = lines.findIndex(line => line.includes('npx wrangler deploy'));

    expect(deletePipeline).toBeGreaterThan(-1);
    expect(deletePipeline).toBeLessThan(deleteStream);
    expect(deleteStream).toBeLessThan(createStream);
    expect(createStream).toBeLessThan(createPipeline);
    expect(createPipeline).toBeLessThan(deploy);
    expect(configAfter).toContain('stream-new-2');
    expect(configAfter).not.toContain('stream-old-1');
  });
});
