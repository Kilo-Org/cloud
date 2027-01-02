import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GH_STACK_INSTALL_PATH, RUNTIME_DISTRIBUTION } from './runtime-distribution.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (relative: string) => readFileSync(path.resolve(here, relative), 'utf8');
const dockerfile = read('../../Dockerfile.containers.runtime-free');
const toolset = read('../../deploy/aws/ec2-image/toolset.sh');

function assignments(text: string, pattern: RegExp): Record<string, string> {
  return Object.fromEntries([...text.matchAll(pattern)].map(([, name, value]) => [name, value]));
}

const dockerArgs = assignments(dockerfile, /^ARG ([A-Z0-9_]+)="([^"]+)"$/gm);
const toolsetVars = assignments(toolset, /^([A-Z0-9_]+)="([^"]+)"$/gm);

describe('runtime distribution contract', () => {
  it('keeps the container and EC2 image toolchain recipes pinned to the shared versions and checksums', () => {
    const distribution = RUNTIME_DISTRIBUTION;
    expect(distribution.node.startsWith(`${distribution.nodeMajor}.`)).toBe(true);
    expect(distribution.ghStackSha256).toBe(distribution.checksums.ghStack.amd64);
    expect(dockerfile).toContain(`ARG SANDBOX_PLATFORM=${distribution.platform}`);

    const expected = {
      NODE_VERSION: distribution.node,
      BUN_VERSION: distribution.bun,
      PNPM_VERSION: distribution.pnpm,
      GLAB_VERSION: distribution.glab,
      GH_VERSION: distribution.gh,
      GH_STACK_VERSION: distribution.ghStack,
      GLAB_SHA256: distribution.checksums.glab.amd64,
      GLAB_SHA256_ARM64: distribution.checksums.glab.arm64,
      GH_SHA256: distribution.checksums.gh.amd64,
      GH_SHA256_ARM64: distribution.checksums.gh.arm64,
      NODE_SHA256: distribution.checksums.node.amd64,
      NODE_SHA256_ARM64: distribution.checksums.node.arm64,
      BUN_SHA256: distribution.checksums.bun.amd64,
      BUN_SHA256_ARM64: distribution.checksums.bun.arm64,
      PNPM_SHA256: distribution.checksums.pnpm,
      GH_STACK_SHA256: distribution.checksums.ghStack.amd64,
      GH_STACK_SHA256_ARM64: distribution.checksums.ghStack.arm64,
    };
    for (const [name, value] of Object.entries(expected)) {
      expect(dockerArgs[name], `Dockerfile ARG ${name}`).toBe(value);
    }

    const ec2Expected = {
      NODE_VERSION: distribution.node,
      BUN_VERSION: distribution.bun,
      PNPM_VERSION: distribution.pnpm,
      GLAB_VERSION: distribution.glab,
      GH_VERSION: distribution.gh,
      GH_STACK_VERSION: distribution.ghStack,
      GLAB_SHA256: distribution.checksums.glab.amd64,
      GH_SHA256: distribution.checksums.gh.amd64,
      NODE_SHA256: distribution.checksums.node.amd64,
      BUN_SHA256: distribution.checksums.bun.amd64,
      PNPM_SHA256: distribution.checksums.pnpm,
      GH_STACK_SHA256: distribution.checksums.ghStack.amd64,
    };
    for (const [name, value] of Object.entries(ec2Expected)) {
      expect(toolsetVars[name], `toolset.sh ${name}`).toBe(value);
    }
  });

  it('installs gh-stack at the shared extension path in both image recipes', () => {
    expect(RUNTIME_DISTRIBUTION.ghStackInstallPath).toBe(GH_STACK_INSTALL_PATH);
    expect(dockerfile).toContain(`install -D -m 0755 /tmp/gh-stack ${GH_STACK_INSTALL_PATH}`);
    expect(toolset).toContain(`install -D -m 0755 "$work/gh-stack" ${GH_STACK_INSTALL_PATH}`);
  });

  it('pins the container workload identity to the shared workload contract', () => {
    const { user, uid, gid, home } = RUNTIME_DISTRIBUTION.workload;
    expect(dockerfile).toContain(`groupadd --gid ${gid} ${user}`);
    expect(dockerfile).toContain(`useradd --uid ${uid} --gid ${user} --no-create-home`);
    expect(dockerfile).toContain(`--home-dir ${home} --shell /usr/sbin/nologin ${user}`);
  });
});
