import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { renderRuntimeBootstrap } from './runtime-bootstrap.js';
import { RUNTIME_BUN_PATH } from '../shared/runtime-distribution.js';
import {
  encodeRuntimeRelease,
  parseRuntimeRelease,
  RUNTIME_DESCRIPTOR_MAX_BYTES,
  runtimeReleaseDescriptorSchema,
  serializeRuntimeRelease,
  type RuntimeInventoryEntry,
  type RuntimeReleaseDescriptor,
} from './runtime-release.js';

// Measured identity of @kilocode/cli-linux-x64-baseline@7.8.17 (plan §2/§6).
const CLI_SHA = 'dd4920830a587aaab8aec12f64afcff640538fba27c5eb645160e64ba5972217';
const CLI_TRANSFER_BYTES = 84_083_125;
const CLI_EXPANDED_BYTES = 325_970_060;
const CLI_FILE_COUNT = 419;
const CONTROL_SHA = 'b'.repeat(64);
const CONTROL_BYTES = 1_048_576;
const CONTROL_FILE_COUNT = 5;

function shaFor(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * A representative CLI inventory with the measured file count and expanded size.
 * Path lengths average the ~33 characters implied by the measured 50,429-byte
 * compact inventory, so the descriptor cap assertion is meaningful rather than
 * trivially small.
 */
function cliInventory(): RuntimeInventoryEntry[] {
  const entries: RuntimeInventoryEntry[] = [];
  const base = Math.floor(CLI_EXPANDED_BYTES / CLI_FILE_COUNT);
  let assigned = 0;
  for (let index = 0; index < CLI_FILE_COUNT; index += 1) {
    const name =
      index === 0
        ? 'package/bin/kilo'
        : `package/lib/${index.toString(16).padStart(6, '0')}/${'f'.repeat(8)}.js`;
    const size = index === CLI_FILE_COUNT - 1 ? CLI_EXPANDED_BYTES - assigned : base;
    assigned += size;
    entries.push(['cli', name, index === 0 ? 0o100755 : 0o100644, size, shaFor(name)]);
  }
  return entries;
}

function controlInventory(): RuntimeInventoryEntry[] {
  const names = [
    'usr/local/bin/kilocode-control-plane-wrapper.js',
    'usr/local/bin/kilo-restore-session.js',
    'usr/local/bin/bb',
    'usr/local/bin/github-review-publish-mcp',
    'usr/local/bin/kilocode-control-plane-supervisor.sh',
  ];
  const base = Math.floor(CONTROL_BYTES / names.length);
  let assigned = 0;
  return names.map((name, index) => {
    const size = index === names.length - 1 ? CONTROL_BYTES - assigned : base;
    assigned += size;
    return ['control', name, 0o100755, size, shaFor(name)] as RuntimeInventoryEntry;
  });
}

function descriptor(): RuntimeReleaseDescriptor {
  return {
    format: 1,
    bootstrap: 1,
    platform: { os: 'linux', arch: 'x64', libc: 'glibc', cpu: 'baseline' },
    abi: 'bun-1.4.4',
    cliVersion: '7.8.17',
    cliExecutable: 'package/bin/kilo',
    wrapperSdkVersion: '7.8.17',
    protocol: 'control-plane-v1',
    artifacts: [
      {
        role: 'cli',
        sha256: CLI_SHA,
        transferBytes: CLI_TRANSFER_BYTES,
        expandedBytes: CLI_EXPANDED_BYTES,
        fileCount: CLI_FILE_COUNT,
      },
      {
        role: 'control',
        sha256: CONTROL_SHA,
        transferBytes: CONTROL_BYTES,
        expandedBytes: CONTROL_BYTES,
        fileCount: CONTROL_FILE_COUNT,
      },
    ],
    caps: {
      maxTransferBytes: 256 * 1024 * 1024,
      maxExpandedBytes: 512 * 1024 * 1024,
      maxFileCount: 2_000,
    },
    inventory: [...cliInventory(), ...controlInventory()],
  };
}

describe('runtime release descriptor', () => {
  it('forwards trusted telemetry and the commit-read gate through the downloaded runtime environment allowlist', () => {
    const command = renderRuntimeBootstrap({
      descriptor: JSON.stringify(descriptor()),
      artifactBaseUrl: 'https://runtime.example.com/artifacts',
      reportUrl: 'https://runtime.example.com/startup',
      allocationId: 'allocation_test',
      grant: 'runtime-test-grant',
      deadlineAt: Date.now() + 300_000,
    });
    const script = command.argv[2];
    const launch = script.split('\n').find(line => line.startsWith('exec /usr/bin/env -i '));
    expect(launch).toContain(
      'CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE="${CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE:-}"'
    );
    for (const key of [
      'CONTROL_WORKLOAD_CGROUP',
      'CONTROL_WORKLOAD_LIMIT_MB',
      'CONTROL_WORKLOAD_RESERVE_MB',
    ]) {
      expect(launch).toContain(`${key}="\${${key}:-}"`);
    }
    for (const key of ['CLOUD_AGENT_SENTRY_DSN', 'CLOUD_AGENT_SENTRY_ENVIRONMENT']) {
      expect(script).toContain(`${key}="\${${key}:-}"`);
    }
    for (const key of ['SENTRY_DSN', 'SENTRY_AUTH_TOKEN', 'SENTRY_ENVIRONMENT']) {
      expect(script).not.toContain(`${key}="\${${key}:-}"`);
    }
  });

  it('serializes the compact descriptor within the 64 KiB launch cap', () => {
    const bytes = serializeRuntimeRelease(descriptor());
    expect(bytes.byteLength).toBeLessThanOrEqual(RUNTIME_DESCRIPTOR_MAX_BYTES);
  });

  it('encodes an already-validated descriptor without schema validation', () => {
    const value = descriptor();
    const expected = serializeRuntimeRelease(value);
    const parse = vi.spyOn(runtimeReleaseDescriptorSchema, 'parse');
    try {
      const bytes = encodeRuntimeRelease(value);
      expect(bytes).toEqual(expected);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('enforces the descriptor byte cap without schema validation', () => {
    const oversized: RuntimeReleaseDescriptor = {
      ...descriptor(),
      cliExecutable: 'x'.repeat(RUNTIME_DESCRIPTOR_MAX_BYTES),
    };
    const parse = vi.spyOn(runtimeReleaseDescriptorSchema, 'parse');
    try {
      expect(() => encodeRuntimeRelease(oversized)).toThrow('above the');
      expect(() =>
        renderRuntimeBootstrap({
          descriptor: oversized,
          artifactBaseUrl: 'https://runtime.example.com/artifacts',
          reportUrl: 'https://runtime.example.com/startup',
          allocationId: 'allocation_test',
          grant: 'runtime-test-grant',
          deadlineAt: Date.now() + 300_000,
        })
      ).toThrow('above the');
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('renders validated descriptor objects without re-parsing and parses strings once', () => {
    const value = descriptor();
    const validated = parseRuntimeRelease(JSON.stringify(value));
    const input = {
      artifactBaseUrl: 'https://runtime.example.com/artifacts',
      reportUrl: 'https://runtime.example.com/startup',
      allocationId: 'allocation_test',
      grant: 'runtime-test-grant',
      deadlineAt: Date.now() + 300_000,
    };
    const parse = vi.spyOn(runtimeReleaseDescriptorSchema, 'parse');
    try {
      const fromObject = renderRuntimeBootstrap({ ...input, descriptor: validated });
      expect(parse).not.toHaveBeenCalled();
      const fromString = renderRuntimeBootstrap({
        ...input,
        descriptor: JSON.stringify(value),
      });
      expect(parse).toHaveBeenCalledTimes(1);
      expect(fromObject).toEqual(fromString);
    } finally {
      parse.mockRestore();
    }
  });

  it('names the setup lock state and the failing stage in the startup-failure report', () => {
    const command = renderRuntimeBootstrap({
      descriptor: JSON.stringify(descriptor()),
      artifactBaseUrl: 'https://runtime.example.com/artifacts',
      reportUrl: 'https://runtime.example.com/startup',
      allocationId: 'allocation_test',
      grant: 'runtime-test-grant',
      deadlineAt: Date.now() + 300_000,
    });
    const script = command.argv[2] ?? '';
    // A refused lock runs the bounded probe and reports its holder.
    expect(script).toContain('/usr/bin/flock -n -E 74 9');
    expect(script).toContain('lock_state=acquired');
    expect(script).toContain('"MainThread":"MainThread"');
    expect(script).toContain('Object.hasOwn(known, processName)');
    // The failure diagnostic must reach the shell before the immediate exit.
    expect(script).toContain('fs.writeSync(1, JSON.stringify(diagnostic))');
    expect(script).toContain('result.holderCommand = unknown ? ');
    // Installer diagnostics travel on stdout, never through a file on the disk
    // that may be the thing that failed.
    expect(script).toContain('install_out=$(');
    expect(script).toContain('diag=$install_out');
    expect(script).toContain('diag=$preflight_out');
    expect(script).not.toContain('.setup.diagnostic');
    expect(script).toContain('stage=install');
    expect(script).toContain('spawnSync(C.bunPath,');
    expect(script).not.toContain("spawnSync('/usr/local/bin/bun'");
    expect(script).toContain(`"bunPath":${JSON.stringify(RUNTIME_BUN_PATH)}`);
    for (const argument of command.argv)
      expect(new TextEncoder().encode(argument).byteLength).toBeLessThan(128 * 1024);
    const syntax = spawnSync('/bin/sh', ['-n'], { input: script, encoding: 'utf8' });
    expect(syntax.status, syntax.stderr).toBe(0);
  });
});
