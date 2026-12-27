import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT_PATH = fileURLToPath(new URL('../pipelines/recreate-stream.sh', import.meta.url).href);
const STREAM_NAME = 'o11y_test_stream';
const PIPELINE_NAME = 'o11y_test_pipeline';

const EXPECTED_API_METRICS_FIELDS = [
  { name: 'provider', type: 'string', required: true },
  { name: 'resolved_model', type: 'string', required: true },
  { name: 'client_name', type: 'string', required: true },
  { name: 'is_error', type: 'bool', required: true },
  { name: 'inference_provider', type: 'string', required: false },
  { name: 'user_byok', type: 'bool', required: true },
  { name: 'kilo_user_id', type: 'string', required: true },
  { name: 'ttfb_ms', type: 'int64', required: true },
  { name: 'complete_request_ms', type: 'int64', required: true },
  { name: 'status_code', type: 'int32', required: true },
  { name: 'created_at', type: 'int64', required: true },
  { name: 'organization_id', type: 'string', required: false },
  { name: 'requested_model', type: 'string', required: false },
  { name: 'mode', type: 'string', required: false },
  { name: 'is_streaming', type: 'bool', required: false },
  { name: 'is_anonymous', type: 'bool', required: false },
  { name: 'stream_outcome', type: 'string', required: false },
  { name: 'tools_available', type: 'string', required: false },
  { name: 'tools_used', type: 'string', required: false },
  { name: 'tools_available_count', type: 'int32', required: false },
  { name: 'tools_used_count', type: 'int32', required: false },
  { name: 'input_tokens', type: 'int64', required: false },
  { name: 'output_tokens', type: 'int64', required: false },
  { name: 'cache_write_tokens', type: 'int64', required: false },
  { name: 'cache_hit_tokens', type: 'int64', required: false },
  { name: 'total_tokens', type: 'int64', required: false },
];

const EXPECTED_SESSION_METRICS_FIELDS = [
  { name: 'platform', type: 'string', required: true },
  { name: 'termination_reason', type: 'string', required: true },
  { name: 'organization_id', type: 'string', required: false },
  { name: 'kilo_user_id', type: 'string', required: true },
  { name: 'model', type: 'string', required: false },
  { name: 'session_duration_ms', type: 'int64', required: true },
  { name: 'time_to_first_response_ms', type: 'int64', required: true },
  { name: 'total_turns', type: 'int32', required: true },
  { name: 'total_steps', type: 'int32', required: true },
  { name: 'total_errors', type: 'int32', required: true },
  { name: 'total_tokens', type: 'int64', required: true },
  { name: 'total_cost', type: 'float64', required: true },
  { name: 'compaction_count', type: 'int32', required: true },
  { name: 'stuck_tool_call_count', type: 'int32', required: true },
  { name: 'auto_compaction_count', type: 'int32', required: true },
  { name: 'metrics_bounded', type: 'bool', required: false },
  { name: 'ingest_version', type: 'int32', required: true },
  { name: 'created_at', type: 'int64', required: true },
];

const FAKE_NPX = `#!/usr/bin/env bash
set -euo pipefail
printf 'npx %s\\n' "$*" >> "$FAKE_LOG"
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--schema-file" ]]; then
    cp "$arg" "$FAKE_SCHEMA_OUT"
  fi
  prev="$arg"
done
case "$*" in
  *"pipelines streams create"*)
    touch "$FAKE_MARKER"
    ;;
  *"pipelines streams list"*)
    if [[ -f "$FAKE_MARKER" ]]; then
      printf '[{"name":"%s","id":"stream-new-2"}]\\n' "$FAKE_STREAM_NAME"
    else
      printf '[{"name":"%s","id":"stream-old-1"}]\\n' "$FAKE_STREAM_NAME"
    fi
    ;;
  *"pipelines list"*)
    printf '[{"name":"%s","id":"pipeline-old-3"}]\\n' "$FAKE_PIPELINE_NAME"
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
  schemaOut: string;
  tempFiles: string[];
}

function runScript(
  wranglerConfig: string,
  args: string[] = [STREAM_NAME, 'schema.json', PIPELINE_NAME, 'o11y_test_sink']
): RunResult {
  const dir = mkdtempSync(join(tmpdir(), 'recreate-stream-'));
  const binDir = join(dir, 'bin');
  const scriptTmpDir = join(dir, 'script-tmp');
  const logPath = join(dir, 'calls.log');
  const schemaOutPath = join(dir, 'created-schema.json');
  try {
    mkdirSync(binDir);
    mkdirSync(scriptTmpDir);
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

    const result = spawnSync('bash', [SCRIPT_PATH, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        CLOUDFLARE_API_TOKEN: 'test-token',
        FAKE_LOG: logPath,
        FAKE_MARKER: join(dir, 'created'),
        FAKE_SCHEMA_OUT: schemaOutPath,
        FAKE_STREAM_NAME: args[0] ?? '',
        FAKE_PIPELINE_NAME: args[args.length - 2] ?? '',
        TMPDIR: scriptTmpDir,
      },
    });

    return {
      status: result.status,
      stderr: result.stderr,
      log: readFileSync(logPath, 'utf8'),
      configAfter: readFileSync(join(dir, 'wrangler.jsonc'), 'utf8'),
      schemaOut: existsSync(schemaOutPath) ? readFileSync(schemaOutPath, 'utf8') : '',
      tempFiles: readdirSync(scriptTmpDir),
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

  it.each([
    ['o11y_api_metrics_stream', EXPECTED_API_METRICS_FIELDS],
    ['o11y_session_metrics_stream', EXPECTED_SESSION_METRICS_FIELDS],
  ])('generates the canonical %s schema from stream-schemas.ts', (streamName, fields) => {
    const { status, stderr, schemaOut, tempFiles } = runScript(
      '{\n  "stream": "stream-old-1"\n}\n',
      [streamName, PIPELINE_NAME, 'o11y_test_sink']
    );

    expect(status, stderr).toBe(0);
    expect(JSON.parse(schemaOut)).toEqual({ fields });
    expect(tempFiles).toEqual([]);
  });

  it('rejects an unknown stream name before touching any resources', () => {
    const { status, stderr, log, tempFiles } = runScript('{\n  "stream": "stream-old-1"\n}\n', [
      'o11y_unknown_stream',
      PIPELINE_NAME,
      'o11y_test_sink',
    ]);

    expect(status).toBe(1);
    expect(stderr).toContain('unknown stream name: o11y_unknown_stream');
    expect(log.trim()).toBe('');
    expect(tempFiles).toEqual([]);
  });
});
